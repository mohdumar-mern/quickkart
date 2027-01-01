import { z } from 'zod';
import type { Connection } from 'mongoose';
import { AppError } from '../common/errors/app-error';
import { parseConfig } from '../config/env';
import { connectDatabase } from '../infrastructure/database/mongodb';
import { createLogger } from '../infrastructure/logger/logger';
import { credentials } from '../modules/auth/auth.validation';
import { createUsers } from '../modules/users/user.service';
import { demoCandidate } from '../modules/products/product.inventory';
import { adjustStock, initializeInventory } from '../modules/inventory/inventory.service';
import { backfillInventory } from '../modules/inventory/inventory.backfill';
import { reconcileInventory } from '../modules/inventory/inventory.reconciliation';
import { identifier } from '../modules/inventory/inventory.validation';
import { catalog } from './demo-catalog';

const logger = createLogger({ NODE_ENV: 'production', LOG_LEVEL: 'info' });
async function seed(db: Connection, legacyIds: Set<string>) {
  const email = credentials.shape.email.parse(process.env.ADMIN_EMAIL);
  const adminId = await (await createUsers(db)).activeAdminId(email);
  await initializeInventory(db);
  const summary = { inserted: 0, skipped: 0, failed: 0 };
  for (const [index, [code, category, brand, model, priceMinor]] of catalog.entries()) {
    const item = await demoCandidate(db, 'DEMO-' + code);
    // Phase 04 has no provenance marker. Require operator attestation AND the original fixture.
    if (
      !item ||
      (!item.demoSeed &&
        !(
          legacyIds.has(item._id.toHexString()) &&
          item.name === brand + ' ' + model &&
          item.category === category &&
          item.brand === brand &&
          item.priceMinor === priceMinor
        ))
    ) {
      summary.skipped++;
      continue;
    }
    const productId = item._id.toHexString();
    const units = [0, 3, 12, 45, 100][index % 5];
    if (!units) {
      summary.skipped++;
      continue;
    }
    try {
      const result = await adjustStock(
        db,
        { productId, units, reason: 'Demo opening stock' },
        adminId,
        'demo-stock-v1-' + productId,
        true,
      );
      if (result.replayed) summary.skipped++;
      else summary.inserted++;
    } catch (error) {
      if (error instanceof AppError && error.code === 'INVENTORY_CONFLICT') {
        summary.skipped++;
        continue;
      }
      summary.failed++;
      logger.error(
        { productId, code: error instanceof AppError ? error.code : 'UNAVAILABLE' },
        'Check backfill and inventory integrity before retrying',
      );
    }
  }
  return summary;
}

async function main() {
  const config = parseConfig(process.env);
  const [operation, ...args] = process.argv.slice(2);
  if (operation === 'seed' && config.NODE_ENV !== 'development') {
    logger.error('Inventory seeding is restricted to development.');
    process.exitCode = 1;
    return;
  }
  const db = await connectDatabase(config.MONGODB_URI, logger);
  try {
    switch (operation) {
      case 'backfill': {
        z.union([z.tuple([]), z.tuple([z.literal('--dry-run')])]).parse(args);
        const report = await backfillInventory(db, args.length === 1);
        logger.info(report, 'Inventory backfill');
        if (report.failed) process.exitCode = 1;
        break;
      }
      case 'seed': {
        const ids = z
          .array(
            z
              .string()
              .startsWith('--legacy-id=')
              .transform((v) => v.slice(12))
              .pipe(identifier),
          )
          .parse(args);
        const summary = await seed(db, new Set(ids));
        logger.info(summary, 'Inventory seed');
        if (summary.failed) process.exitCode = 1;
        break;
      }
      case 'reconcile': {
        z.tuple([]).parse(args);
        const report = await reconcileInventory(db);
        logger.info(report, 'Inventory reconciliation');
        if (report.discrepancies) process.exitCode = 2;
        break;
      }
      default:
        throw new Error('Unknown command');
    }
  } finally {
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  logger.error(
    { kind: error instanceof Error ? error.name : 'Unknown' },
    'Inventory operation incomplete. Check arguments, active administrator, replica set and validation settings. Retry before interpreting discrepancies.',
  );
  process.exitCode = 1;
});
