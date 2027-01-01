import { mongo, type Connection, type ClientSession, type Types } from 'mongoose';
import { auditSales, hasSale } from '../flash-sales/flash-sale.policy';
import { catalogIds, catalogEntry } from '../products/product.inventory';
import { inventoryStore, maxStock, type Balance } from './inventory.model';
import { delta } from './inventory.service';

interface Issue {
  code: string;
  productId?: string;
  inventoryId?: string;
  revision?: number;
}
function valid(value: number) {
  return Number.isSafeInteger(value) && value >= 0 && value <= maxStock;
}
function matches(a: Balance, b: Balance) {
  return a.available === b.available && a.reserved === b.reserved && a.sold === b.sold;
}
function total(row: Balance) {
  return row.available + row.reserved + row.sold;
}

async function inspect(db: Connection, session: ClientSession) {
  const { buckets, movements } = inventoryStore(db);
  const options = { session, batchSize: 100 };
  const details: Issue[] = [];
  const counts: Record<string, number> = {};
  let saleCount = 0,
    pendingSettlement = 0,
    transfers = 0;
  const now = new Date();
  let products = 0,
    inventory = 0,
    events = 0,
    discrepancies = 0;
  let stored = 0n,
    adjusted = 0n;
  function report(issue: Issue) {
    discrepancies++;
    counts[issue.code] = (counts[issue.code] ?? 0) + 1;
    if (details.length < 100) details.push(issue);
  }
  for await (const { _id: productId } of catalogIds(db, session)) {
    products++;
    if (
      !(await buckets.findOne({ productId, saleId: null }, { session, projection: { _id: 1 } }))
    ) {
      report({ code: 'MISSING_GENERAL', productId: productId.toHexString() });
    }
  }
  // Keep only a running balance and the current product's totals, even for long histories.
  let current: string | undefined;
  let supply = 0n,
    ledger = 0n;
  function finishProduct() {
    if (current && (supply !== ledger || supply > BigInt(maxStock)))
      report({ code: 'PRODUCT_TOTAL', productId: current });
    stored += supply;
    adjusted += ledger;
    supply = ledger = 0n;
  }
  for await (const bucket of buckets.find({}, options).sort({ productId: 1, saleId: 1 })) {
    inventory++;
    const productId = bucket.productId.toHexString();
    const inventoryId = bucket._id.toHexString();
    const issue = (code: string, revision?: number) =>
      report({ code, productId, inventoryId, revision });
    if (productId !== current) {
      finishProduct();
      current = productId;
    }
    if (bucket.saleId && !(await hasSale(db, session, bucket.saleId, bucket.productId)))
      issue('ORPHAN_SALE_BUCKET');
    if (!(await catalogEntry(db, bucket.productId, session))) issue('ORPHAN_BUCKET');
    if (
      ![bucket.available, bucket.reserved, bucket.sold, total(bucket)].every(valid) ||
      (bucket.saleId === null && (bucket.reserved !== 0 || bucket.sold !== 0))
    )
      issue('INVALID_BALANCE');
    if (Number.isSafeInteger(total(bucket))) supply += BigInt(total(bucket));
    let balance: Balance = { available: 0, reserved: 0, sold: 0 };
    let revision = 0;
    let allocated = 0,
      returned = 0;
    for await (const event of movements
      .find({ inventoryId: bucket._id }, options)
      .sort({ revision: 1 })) {
      events++;
      revision++;
      if (event.revision !== revision) issue('REVISION_GAP', revision);
      if (
        !event.productId.equals(bucket.productId) ||
        String(event.saleId) !== String(bucket.saleId)
      )
        issue('WRONG_REFERENCE', revision);
      if (!event.balanceBefore || !matches(balance, event.balanceBefore))
        issue('WRONG_BEFORE', revision);
      const change = delta(event.kind, event.units);
      if (
        !change ||
        !Number.isSafeInteger(event.units) ||
        event.units === 0 ||
        Math.abs(event.units) > maxStock
      ) {
        issue('INVALID_EVENT', revision);
        continue;
      }
      if (event.kind === 'ADJUST') {
        ledger += BigInt(event.units);
        if (!event.keyHash || !event.adminId || event.saleId || event.orderId || !event.reason)
          issue('INVALID_ADJUSTMENT', revision);
      } else if (event.kind === 'ALLOCATE' || event.kind === 'RETURN') {
        if (
          !event.transferId ||
          !event.transferSaleId ||
          !event.peerInventoryId ||
          (bucket.saleId && !bucket.saleId.equals(event.transferSaleId)) ||
          (event.kind === 'ALLOCATE') !== (bucket.saleId ? event.units > 0 : event.units < 0)
        )
          issue('INVALID_TRANSFER', revision);
        if (bucket.saleId) {
          if (event.kind === 'ALLOCATE') allocated += event.units;
          else returned -= event.units;
        }
      } else if (!event.orderId || !event.saleId || event.units < 1)
        issue('INVALID_RESERVATION', revision);
      balance = {
        available: balance.available + change.available,
        reserved: balance.reserved + change.reserved,
        sold: balance.sold + change.sold,
      };
      if (
        !Object.values(balance).every(valid) ||
        !event.balanceAfter ||
        !matches(balance, event.balanceAfter)
      )
        issue('WRONG_AFTER', revision);
    }
    if (bucket.saleId && allocated !== returned + total(bucket)) issue('SALE_TOTAL');
    if (bucket.revision !== revision) issue('REVISION_MISMATCH', revision);
    if (!matches(balance, bucket)) issue('BALANCE_MISMATCH');
  }
  finishProduct();

  for await (const s of auditSales(db, session)) {
    saleCount++;
    const issue = (code: string) =>
      report({
        code,
        productId: s.productId.toHexString(),
        inventoryId: s.inventoryId.toHexString(),
      });
    const bucket = await buckets.findOne(
      { _id: s.inventoryId, productId: s.productId, saleId: s._id },
      { session },
    );
    if (!bucket) {
      issue('MISSING_SALE_BUCKET');
      continue;
    }
    const allocation = await movements.findOne(
      { inventoryId: s.inventoryId, kind: 'ALLOCATE' },
      { session },
    );
    if (
      !allocation ||
      allocation.units !== s.allocation ||
      !allocation.adminId?.equals(s.createdBy) ||
      allocation.revision !== 1
    )
      issue('SALE_ALLOCATION');
    if (s.allocation !== total(bucket) + s.returned) issue('SALE_ACCOUNTING');
    if (s.cancelledAt && (total(bucket) !== 0 || s.returned !== s.allocation || !s.finalizedAt))
      issue('CANCELLED_BALANCE');
    if (s.finalizedAt && bucket.available !== 0) issue('SETTLED_BALANCE');
    if (!s.finalizedAt && !s.cancelledAt && s.endsAt <= now) pendingSettlement++;
  }

  // Only keep the current pair in memory. A transfer never participates in
  // order-reference grouping or in external ADJUST supply.
  let previousTransfer: Types.ObjectId | undefined;
  let first: import('./inventory.model').Movement | undefined;
  const badPair = (row: import('./inventory.model').Movement) =>
    report({
      code: 'TRANSFER_PAIR',
      inventoryId: row.inventoryId.toHexString(),
      revision: row.revision,
    });
  for await (const row of movements
    .find({ transferId: { $type: 'objectId' } }, options)
    .sort({ transferId: 1, inventoryId: 1 })) {
    if (!first?.transferId?.equals(row.transferId)) {
      if (previousTransfer?.equals(row.transferId)) badPair(row);
      if (first) badPair(first);
      first = row;
      continue;
    }
    if (
      first.kind !== row.kind ||
      first.units !== -row.units ||
      !first.productId.equals(row.productId) ||
      !first.transferSaleId?.equals(row.transferSaleId) ||
      !first.peerInventoryId?.equals(row.inventoryId) ||
      !row.peerInventoryId?.equals(first.inventoryId) ||
      Boolean(first.saleId) === Boolean(row.saleId) ||
      String(first.adminId) !== String(row.adminId) ||
      +first.createdAt !== +row.createdAt
    )
      badPair(first);
    previousTransfer = row.transferId;
    transfers++;
    first = undefined;
  }
  if (first) badPair(first);

  const orphans = movements.aggregate<{ inventoryId: Types.ObjectId; productId: Types.ObjectId }>(
    [
      {
        $lookup: {
          from: buckets.collectionName,
          localField: 'inventoryId',
          foreignField: '_id',
          as: 'bucket',
        },
      },
      { $match: { bucket: { $size: 0 } } },
      { $project: { inventoryId: 1, productId: 1 } },
    ],
    options,
  );
  for await (const row of orphans)
    report({
      code: 'ORPHAN_MOVEMENT',
      inventoryId: row.inventoryId.toHexString(),
      productId: row.productId.toHexString(),
    });

  // Check historical imports as well as normal collections with unique indexes.
  const duplicates = movements.aggregate<{ inventoryId: Types.ObjectId }>(
    [
      { $match: { kind: { $nin: ['ALLOCATE', 'RETURN'] } } },
      {
        $group: {
          _id: {
            $cond: [
              { $eq: ['$kind', 'ADJUST'] },
              { admin: '$adminId', key: '$keyHash' },
              { order: '$orderId', reserve: { $eq: ['$kind', 'RESERVE'] } },
            ],
          },
          count: { $sum: 1 },
          inventoryId: { $first: '$inventoryId' },
        },
      },
      { $match: { count: { $gt: 1 } } },
      { $project: { inventoryId: 1, _id: 0 } },
    ],
    { ...options, allowDiskUse: true },
  );
  for await (const row of duplicates)
    report({ code: 'DUPLICATE_REFERENCE', inventoryId: row.inventoryId.toHexString() });
  return {
    products,
    saleCount,
    pendingSettlement,
    transfers,
    inventory,
    events,
    stored: stored.toString(),
    adjusted: adjusted.toString(),
    discrepancies,
    counts,
    details,
  };
}

export async function reconcileInventory(db: Connection) {
  // Use one read-only point in time for product, bucket and ledger cursors.
  for (let attempt = 0; ; attempt++) {
    const session = await db.startSession({ snapshot: true });
    try {
      return await inspect(db, session);
    } catch (error) {
      if (
        attempt >= 2 ||
        !(error instanceof mongo.MongoServerError && (error.code === 246 || error.code === 286))
      )
        throw error;
    } finally {
      await session.endSession();
    }
  }
}
