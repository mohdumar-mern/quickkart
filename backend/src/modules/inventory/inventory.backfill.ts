import { mongo, type Connection } from 'mongoose';
import { catalogIds } from '../products/product.inventory';
import { initializeInventory, inventoryStore } from './inventory.model';
import { initialBucket } from './inventory.service';

export async function backfillInventory(db: Connection, dryRun: boolean) {
  if (!dryRun) await initializeInventory(db);
  const { buckets, movements } = inventoryStore(db);
  const summary = {
    dryRun,
    scanned: 0,
    missing: 0,
    created: 0,
    skipped: 0,
    failed: 0,
    failures: [] as { productId: string; code: string }[],
  };
  for await (const { _id: productId } of catalogIds(db)) {
    summary.scanned++;
    const target = { productId, saleId: null };
    try {
      if (await buckets.findOne(target, { projection: { _id: 1 } })) {
        summary.skipped++;
        continue;
      }
      summary.missing++;
      if (await movements.findOne(target, { projection: { _id: 1 } })) {
        if (await buckets.findOne(target)) {
          summary.skipped++;
          continue;
        }
        summary.failed++;
        if (summary.failures.length < 100)
          summary.failures.push({ productId: productId.toHexString(), code: 'ORPHAN_HISTORY' });
        continue;
      }
      if (dryRun) continue;
      // One insert, no opening event. A concurrent initializer can only win once.
      try {
        await buckets.insertOne(initialBucket(productId), { writeConcern: { w: 'majority' } });
        summary.created++;
      } catch (error) {
        if (
          error instanceof mongo.MongoServerError &&
          error.code === 11000 &&
          (await buckets.findOne(target))
        ) {
          summary.skipped++;
          continue;
        }
        throw error;
      }
    } catch {
      summary.failed++;
      if (summary.failures.length < 100)
        summary.failures.push({
          productId: productId.toHexString(),
          code: 'CHECK_DATABASE_AND_RETRY',
        });
    }
  }
  return summary;
}
