import { mongo, type Connection, type ClientSession, type Types } from 'mongoose';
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
    if (!(await catalogEntry(db, bucket.productId, session))) issue('ORPHAN_BUCKET');
    if (
      ![bucket.available, bucket.reserved, bucket.sold, total(bucket)].every(valid) ||
      (bucket.saleId === null && (bucket.reserved !== 0 || bucket.sold !== 0))
    )
      issue('INVALID_BALANCE');
    if (Number.isSafeInteger(total(bucket))) supply += BigInt(total(bucket));
    let balance: Balance = { available: 0, reserved: 0, sold: 0 };
    let revision = 0;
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
    if (bucket.revision !== revision) issue('REVISION_MISMATCH', revision);
    if (!matches(balance, bucket)) issue('BALANCE_MISMATCH');
  }
  finishProduct();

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
