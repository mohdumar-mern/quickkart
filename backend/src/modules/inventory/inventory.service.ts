import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { mongo, Types, type ClientSession, type Connection } from 'mongoose';
import { AppError } from '../../common/errors/app-error';
import { transaction } from '../../infrastructure/database/transaction';
import { guardAdjustment } from '../products/product.inventory';
import {
  inventoryStore,
  maxStock,
  type Balance,
  type Bucket,
  type Movement,
  type ReservationKind,
} from './inventory.model';
import {
  identifier,
  keySchema,
  reservation,
  signedAdjustment,
  type Adjustment,
  type Reservation,
} from './inventory.validation';

export { initializeInventory } from './inventory.model';

export function inconsistent() {
  return new AppError(500, 'INVENTORY_INCONSISTENT', 'Inventory integrity check failed.');
}
export function missingInventory() {
  return new AppError(404, 'INVENTORY_NOT_FOUND', 'Inventory has not been initialized.');
}
function limitExceeded() {
  return new AppError(409, 'INVENTORY_LIMIT_EXCEEDED', 'Inventory limit exceeded.');
}
function requireTransaction(session: ClientSession) {
  if (!session.inTransaction()) throw new Error('Inventory writes require a transaction');
}
export function initialBucket(productId: Types.ObjectId): Bucket {
  const now = new Date();
  return {
    _id: new Types.ObjectId(),
    productId,
    saleId: null,
    available: 0,
    reserved: 0,
    sold: 0,
    revision: 0,
    createdAt: now,
    updatedAt: now,
  };
}
export async function initializeGeneral(
  db: Connection,
  productId: Types.ObjectId,
  session: ClientSession,
): Promise<void> {
  requireTransaction(session);
  await inventoryStore(db).buckets.insertOne(initialBucket(productId), { session });
}

export async function availability(
  db: Connection,
  productIds: string[],
): Promise<Map<string, boolean>> {
  if (!productIds.length) return new Map();
  const rows = await inventoryStore(db)
    .buckets.find(
      { productId: { $in: productIds.map((id) => new Types.ObjectId(id)) }, saleId: null },
      { projection: { productId: 1, available: 1 } },
    )
    .toArray();
  return new Map(rows.map((row) => [row.productId.toHexString(), row.available > 0]));
}

export function delta(kind: Movement['kind'], units: number): Balance {
  switch (kind) {
    case 'ADJUST':
      return { available: units, reserved: 0, sold: 0 };
    case 'RESERVE':
      return { available: -units, reserved: units, sold: 0 };
    case 'CANCEL':
    case 'EXPIRE':
      return { available: units, reserved: -units, sold: 0 };
    case 'CONFIRM':
      return { available: 0, reserved: -units, sold: units };
  }
}

type Event = Pick<
  Movement,
  '_id' | 'productId' | 'saleId' | 'kind' | 'units' | 'orderId' | 'adminId' | 'keyHash' | 'reason'
>;

async function change(
  db: Connection,
  event: Event,
  session: ClientSession,
  openingOnly = false,
  heldInventoryId?: Types.ObjectId,
): Promise<Movement> {
  requireTransaction(session);
  const { buckets, movements } = inventoryStore(db);
  const { kind, units, productId, saleId } = event;
  const changeBy = delta(kind, units);
  const target = { productId, saleId };
  const now = new Date();
  const bounds = (difference: number) => ({
    $gte: Math.max(0, -difference),
    $lte: maxStock - Math.max(0, difference),
  });
  const prior = await buckets.findOneAndUpdate(
    {
      ...target,
      ...(heldInventoryId && { _id: heldInventoryId }),
      revision: openingOnly ? 0 : { $lt: maxStock },
      available: openingOnly ? 0 : bounds(changeBy.available),
      reserved: saleId ? bounds(changeBy.reserved) : 0,
      sold: saleId ? bounds(changeBy.sold) : 0,
    },
    { $inc: { ...changeBy, revision: 1 }, $set: { updatedAt: now } },
    { session, returnDocument: 'before' },
  );
  if (!prior) {
    const bucket = await buckets.findOne(target, { session });
    if (!bucket) throw saleId ? inconsistent() : missingInventory();
    if (openingOnly) throw new AppError(409, 'INVENTORY_CONFLICT', 'Inventory already used.');
    if (bucket.revision >= maxStock || bucket.available + changeBy.available > maxStock)
      throw limitExceeded();
    if (bucket.available < -changeBy.available && bucket.available >= 0)
      throw new AppError(409, 'INSUFFICIENT_STOCK', 'Insufficient available stock.');
    throw inconsistent();
  }
  const { available, reserved, sold } = prior;
  const movement: Movement = {
    ...event,
    inventoryId: prior._id,
    revision: prior.revision + 1,
    createdAt: now,
    balanceBefore: { available, reserved, sold },
    balanceAfter: {
      available: available + changeBy.available,
      reserved: reserved + changeBy.reserved,
      sold: sold + changeBy.sold,
    },
  };
  await movements.insertOne(movement, { session });
  return movement;
}

export function movementView(row: Movement) {
  return {
    id: row._id.toHexString(),
    inventoryId: row.inventoryId.toHexString(),
    productId: row.productId.toHexString(),
    saleId: row.saleId?.toHexString() ?? null,
    orderId: row.orderId?.toHexString() ?? null,
    adminId: row.adminId?.toHexString() ?? null,
    kind: row.kind,
    units: row.units,
    type: row.kind === 'ADJUST' ? (row.units > 0 ? 'STOCK_IN' : 'STOCK_OUT') : row.kind,
    quantity: Math.abs(row.units),
    reason: row.reason,
    revision: row.revision,
    balanceBefore: row.balanceBefore,
    balanceAfter: row.balanceAfter,
    createdAt: row.createdAt.toISOString(),
  };
}
export type MovementView = ReturnType<typeof movementView>;

export function prepareAdjustment(
  db: Connection,
  input: Adjustment,
  admin: string,
  key: string,
  openingOnly = false,
) {
  const { productId: id, units, reason } = signedAdjustment.parse(input);
  const productId = new Types.ObjectId(id);
  const scope = {
    adminId: new Types.ObjectId(identifier.parse(admin)),
    kind: 'ADJUST' as const,
    keyHash: createHash('sha256').update(keySchema.parse(key)).digest('hex'),
  };
  const { movements, buckets } = inventoryStore(db);
  const movementId = new Types.ObjectId();
  let retries = 0;
  async function replay(session?: ClientSession) {
    const existing = await movements.findOne(
      scope,
      session ? { session } : { readConcern: { level: 'majority' } },
    );
    if (!existing) return null;
    if (
      !existing.productId.equals(productId) ||
      existing.units !== units ||
      existing.reason !== reason
    )
      throw new AppError(
        409,
        'IDEMPOTENCY_CONFLICT',
        'Key already used for a different adjustment.',
      );
    return { data: movementView(existing), replayed: true, retries };
  }

  async function apply(session: ClientSession, attempt = 0) {
    requireTransaction(session);
    retries = attempt;
    const prior = await replay(session);
    if (prior) return prior;
    await guardAdjustment(db, productId, session);
    if (units > 0) {
      const totals = await buckets
        .aggregate<{ total: number }>(
          [
            { $match: { productId } },
            {
              $group: {
                _id: null,
                total: { $sum: { $add: ['$available', '$reserved', '$sold'] } },
              },
            },
          ],
          { session },
        )
        .next();
      if (totals && totals.total > maxStock - units) throw limitExceeded();
    }
    const row = await change(
      db,
      { ...scope, _id: movementId, productId, units, reason, saleId: null, orderId: null },
      session,
      openingOnly,
    );
    return { data: movementView(row), replayed: false, retries };
  }
  return { apply, recover: () => replay() };
}

export async function adjustStock(
  db: Connection,
  input: Adjustment,
  admin: string,
  key: string,
  openingOnly = false,
) {
  const { apply, recover } = prepareAdjustment(db, input, admin, key, openingOnly);
  try {
    return await transaction(db, apply, recover);
  } catch (error) {
    // The winner can be on another product and therefore outside our old snapshot.
    if (error instanceof mongo.MongoServerError && error.code === 11000) {
      const winner = await recover();
      if (winner) return winner;
      const pattern: unknown = error.keyPattern;
      if (pattern && typeof pattern === 'object' && 'keyHash' in pattern) {
        for (const ms of [25, 75, 200]) {
          await delay(ms);
          const committed = await recover();
          if (committed) return committed;
        }
        throw new AppError(503, 'UNAVAILABLE', 'Retry the adjustment with the same key.');
      }
      throw inconsistent();
    }
    throw error;
  }
}

// The order owner must guard its order transition in this same transaction.
// The reservation movement proves which sale, order and quantity may be consumed.
export async function applyReservation(
  db: Connection,
  session: ClientSession,
  kind: ReservationKind,
  input: Reservation,
): Promise<MovementView> {
  requireTransaction(session);
  const request = reservation.parse(input);
  const productId = new Types.ObjectId(request.productId);
  const saleId = new Types.ObjectId(request.saleId);
  const orderId = new Types.ObjectId(request.orderId);
  const { movements } = inventoryStore(db);
  const events = await movements.find({ orderId }, { session }).limit(3).toArray();
  const hold = events[0];
  if (
    kind === 'RESERVE'
      ? events.length !== 0
      : events.length !== 1 ||
        hold?.kind !== 'RESERVE' ||
        !hold.productId.equals(productId) ||
        !hold.saleId?.equals(saleId) ||
        hold.units !== request.quantity
  )
    throw new AppError(
      409,
      'INVENTORY_CONFLICT',
      'Reservation reference does not match an open hold.',
    );
  const row = await change(
    db,
    {
      _id: new Types.ObjectId(),
      productId,
      saleId,
      orderId,
      kind,
      units: request.quantity,
      adminId: null,
      reason: null,
      keyHash: null,
    },
    session,
    false,
    hold?.inventoryId,
  );
  return movementView(row);
}
