import { mongo, Types, type ClientSession, type Connection } from 'mongoose';
import { AppError } from '../../common/errors/app-error';
import { keyDigest, resolveDuplicate } from '../../infrastructure/database/idempotency';
import { transaction } from '../../infrastructure/database/transaction';
import { guardAdjustment } from '../products/product.inventory';
import { inconsistent, saleBalance, transferStock } from '../inventory/inventory.service';
import { identifier, keySchema } from '../inventory/inventory.validation';
import { day, sales, type Sale } from './flash-sale.model';
import { effectiveStatus, serverTime, type Clock } from './flash-sale.policy';
import { cancellation, invalidTime, parseSale, type SaleInput } from './flash-sale.validation';

export function missingSale() {
  return new AppError(404, 'FLASH_SALE_NOT_FOUND', 'Flash sale not found.');
}
function conflict() {
  return new AppError(409, 'IDEMPOTENCY_CONFLICT', 'Key used with another request.');
}
export function configuration(s: Sale) {
  return {
    id: s._id.toHexString(),
    productId: s.productId.toHexString(),
    name: s.name,
    description: s.description,
    originalPriceMinor: s.originalPriceMinor,
    salePriceMinor: s.priceMinor,
    currency: s.currency,
    startsAt: s.startsAt.toISOString(),
    endsAt: s.endsAt.toISOString(),
  };
}
function receipt(s: Sale, cancel: boolean) {
  return {
    ...configuration(s),
    inventoryId: s.inventoryId.toHexString(),
    allocatedQuantity: s.allocation,
    createdBy: s.createdBy.toHexString(),
    createdAt: s.createdAt.toISOString(),
    status: cancel ? 'CANCELLED' : 'SCHEDULED',
    available: cancel ? 0 : s.allocation,
    returned: cancel ? s.allocation : 0,
    ...(cancel && {
      cancelledAt: s.cancelledAt?.toISOString(),
      cancelledBy: s.cancelledBy?.toHexString(),
      reason: s.cancelReason,
    }),
  };
}
type Result = { data: ReturnType<typeof receipt>; replayed: boolean; retries: number };
async function mutation(
  db: Connection,
  scope:
    | { createdBy: Types.ObjectId; createKey: string }
    | { cancelledBy: Types.ObjectId; cancelKey: string },
  matches: (sale: Sale) => boolean,
  perform: (session: ClientSession) => Promise<Sale>,
): Promise<Result> {
  let retries = 0;
  const cancel = 'cancelKey' in scope;
  async function replay(session?: ClientSession) {
    const found = await sales(db).findOne(
      scope,
      session ? { session } : { readConcern: { level: 'majority' } },
    );
    if (!found) return null;
    if (!matches(found)) throw conflict();
    return { data: receipt(found, cancel), replayed: true, retries };
  }
  try {
    return await transaction(
      db,
      async (session, attempt) => {
        retries = attempt;
        const existing = await replay(session);
        if (existing) return existing;
        const sale = await perform(session);
        return { data: receipt(sale, cancel), replayed: false, retries };
      },
      () => replay(),
    );
  } catch (error) {
    if (error instanceof mongo.MongoServerError && error.code === 11000) {
      const winner = await replay();
      if (winner) return winner;
      const pattern: unknown = error.keyPattern;
      if (pattern && typeof pattern === 'object' && 'seedId' in pattern)
        throw new AppError(409, 'FLASH_SALE_SEEDED', 'Demo already allocated.');
      if (
        pattern &&
        typeof pattern === 'object' &&
        ('createKey' in pattern || 'cancelKey' in pattern)
      )
        return resolveDuplicate(() => replay());
      throw inconsistent();
    }
    throw error;
  }
}

export function createSale(
  db: Connection,
  request: SaleInput,
  actor: string,
  key: string,
  clock: Clock = serverTime,
  seedId: string | null = null,
) {
  const input = parseSale({
    ...request,
    startsAt: request.startsAt.toISOString(),
    endsAt: request.endsAt.toISOString(),
  });
  const {
    name,
    description,
    startsAt,
    endsAt,
    salePriceMinor: priceMinor,
    allocatedQuantity: allocation,
  } = input;
  const productId = new Types.ObjectId(input.productId);
  const scope = {
    createdBy: new Types.ObjectId(identifier.parse(actor)),
    createKey: keyDigest(keySchema.parse(key)),
  };
  const _id = new Types.ObjectId(),
    inventoryId = new Types.ObjectId();
  return mutation(
    db,
    scope,
    (s) =>
      s.productId.equals(productId) &&
      s.name === name &&
      s.description === description &&
      s.priceMinor === priceMinor &&
      s.allocation === allocation &&
      +s.startsAt === +startsAt &&
      +s.endsAt === +endsAt,
    async (session) => {
      const product = await guardAdjustment(db, productId, session);
      const now = clock();
      if (
        startsAt <= now ||
        +startsAt - +now > 180 * day ||
        endsAt <= startsAt ||
        +endsAt - +startsAt > 30 * day
      )
        throw invalidTime();
      if (priceMinor >= product.priceMinor)
        throw new AppError(
          400,
          'FLASH_SALE_INVALID_PRICE',
          'Sale price must be below the current product price.',
        );
      if (
        await sales(db).findOne(
          { productId, cancelledAt: null, startsAt: { $lt: endsAt }, endsAt: { $gt: startsAt } },
          { session, projection: { _id: 1 } },
        )
      )
        throw new AppError(409, 'FLASH_SALE_OVERLAP', 'The product has an overlapping sale.');
      const sale: Sale = {
        _id,
        productId,
        inventoryId,
        name,
        description,
        originalPriceMinor: product.priceMinor,
        priceMinor,
        currency: 'INR',
        allocation,
        startsAt,
        endsAt,
        createdAt: now,
        updatedAt: now,
        activatedAt: null,
        finalizedAt: null,
        returned: 0,
        revision: 0,
        cancelledAt: null,
        cancelledBy: null,
        cancelReason: null,
        cancelKey: null,
        seedId,
        ...scope,
      };
      await sales(db).insertOne(sale, { session });
      try {
        await transferStock(db, session, {
          productId,
          saleId: _id,
          inventoryId,
          kind: 'ALLOCATE',
          units: allocation,
          adminId: scope.createdBy,
          now,
        });
      } catch (error) {
        if (error instanceof AppError && error.code === 'INSUFFICIENT_STOCK')
          throw new AppError(
            409,
            'FLASH_SALE_INSUFFICIENT_STOCK',
            'Insufficient general inventory.',
          );
        throw error;
      }
      return sale;
    },
  );
}

export async function closeSale(
  db: Connection,
  session: ClientSession,
  s: Sale,
  now: Date,
  cancel?: { cancelledBy: Types.ObjectId; cancelKey: string; cancelReason: string },
) {
  const bucket = await saleBalance(db, session, s.productId, s._id);
  const units = bucket.available;
  if (
    !s.inventoryId.equals(bucket._id) ||
    s.returned + units + bucket.reserved + bucket.sold !== s.allocation ||
    (cancel && units !== s.allocation)
  )
    throw inconsistent();
  const updated = await sales(db).findOneAndUpdate(
    {
      _id: s._id,
      revision: s.revision,
      cancelledAt: null,
      finalizedAt: null,
      ...(cancel ? { startsAt: { $gt: now }, activatedAt: null } : { endsAt: { $lte: now } }),
    },
    {
      $set: { updatedAt: now, finalizedAt: now, ...(cancel && { ...cancel, cancelledAt: now }) },
      $inc: { returned: units, revision: 1 },
    },
    { session, returnDocument: 'after' },
  );
  if (!updated) throw inconsistent();
  if (units)
    await transferStock(db, session, {
      productId: s.productId,
      saleId: s._id,
      inventoryId: s.inventoryId,
      kind: 'RETURN',
      units,
      adminId: cancel?.cancelledBy ?? null,
      now,
    });
  return updated;
}

export function cancelSale(
  db: Connection,
  id: string,
  body: unknown,
  actor: string,
  key: string,
  clock: Clock = serverTime,
) {
  const _id = new Types.ObjectId(identifier.parse(id));
  const { reason } = cancellation.parse(body);
  const scope = {
    cancelledBy: new Types.ObjectId(identifier.parse(actor)),
    cancelKey: keyDigest(keySchema.parse(key)),
  };
  return mutation(
    db,
    scope,
    (s) => s._id.equals(_id) && s.cancelReason === reason,
    async (session) => {
      const s = await sales(db).findOne({ _id }, { session });
      if (!s) throw missingSale();
      const now = clock();
      switch (effectiveStatus(s, now)) {
        case 'CANCELLED':
          throw new AppError(409, 'FLASH_SALE_CANCELLED', 'Sale already cancelled.');
        case 'ENDED':
          throw new AppError(409, 'FLASH_SALE_ALREADY_ENDED', 'Sale already ended.');
        case 'ACTIVE':
          throw new AppError(
            409,
            'FLASH_SALE_CANNOT_CANCEL',
            'Only scheduled sales can be cancelled.',
          );
        case 'SCHEDULED':
          return closeSale(db, session, s, now, { ...scope, cancelReason: reason });
      }
    },
  );
}
