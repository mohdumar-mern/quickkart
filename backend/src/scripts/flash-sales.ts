import { z } from 'zod';
import type { Connection } from 'mongoose';
import { parseConfig } from '../config/env';
import { connectDatabase } from '../infrastructure/database/mongodb';
import { createLogger } from '../infrastructure/logger/logger';
import { AppError } from '../common/errors/app-error';
import { credentials } from '../modules/auth/auth.validation';
import { lookupActiveAdmin } from '../modules/users/user.service';
import { demoCandidate } from '../modules/products/product.inventory';
import { initializeInventory, generalAvailable } from '../modules/inventory/inventory.service';
import {
  demoSlotTaken,
  demoWindowOccupied,
  initializeSales,
} from '../modules/flash-sales/flash-sale.model';
import { createSale } from '../modules/flash-sales/flash-sale.service';
import { lifecycle } from '../modules/flash-sales/flash-sale.lifecycle';
import { catalog } from './demo-catalog';

const log = createLogger({ NODE_ENV: 'production', LOG_LEVEL: 'info' });
async function seed(db: Connection, dryRun: boolean, short: boolean) {
  const admin = await lookupActiveAdmin(db, credentials.shape.email.parse(process.env.ADMIN_EMAIL));
  const summary = { dryRun, short, eligible: 0, inserted: 0, skipped: 0, failed: 0 };
  const used = new Set<string>();
  for (let i = 0; i < (short ? 1 : 3); i++) {
    const seedId = 'demo-sale-v1-' + (short ? 'short' : 'regular') + '-' + i;
    if (await demoSlotTaken(db, seedId)) {
      summary.skipped++;
      continue;
    }
    const startsAt = new Date(Date.now() + (short ? 30000 : (i + 1) * 3600000));
    const endsAt = new Date(+startsAt + (short ? 60000 : 3600000));
    let found = false;
    for (const [code] of catalog) {
      if (used.has(code)) continue;
      const product = await demoCandidate(db, 'DEMO-' + code);
      if (!product?.demoSeed || product.priceMinor < 2) continue;
      if (
        ((await generalAvailable(db, product._id)) ?? 0) < 2 ||
        (await demoWindowOccupied(db, product._id, startsAt, endsAt))
      )
        continue;
      used.add(code);
      found = true;
      summary.eligible++;
      if (dryRun) break;
      try {
        const result = await createSale(
          db,
          {
            productId: product._id.toHexString(),
            name: short ? 'One minute demo' : 'Demo sale ' + (i + 1),
            description: null,
            salePriceMinor: Math.floor(product.priceMinor * 0.8),
            allocatedQuantity: 2,
            startsAt,
            endsAt,
          },
          admin,
          seedId,
          undefined,
          seedId,
        );
        if (result.replayed) summary.skipped++;
        else summary.inserted++;
      } catch (error) {
        if (
          error instanceof AppError &&
          ['FLASH_SALE_SEEDED', 'IDEMPOTENCY_CONFLICT'].includes(error.code) &&
          (await demoSlotTaken(db, seedId))
        )
          summary.skipped++;
        else {
          summary.failed++;
          log.error(
            {
              productId: product._id.toHexString(),
              code: error instanceof AppError ? error.code : 'UNAVAILABLE',
            },
            'Demo sale failed',
          );
        }
      }
      break;
    }
    if (!found) summary.skipped++;
  }
  return summary;
}

async function main() {
  const config = parseConfig(process.env);
  const operation = z.enum(['reconcile', 'seed']).parse(process.argv[2]);
  const args = z.array(z.enum(['--dry-run', '--short'])).parse(process.argv.slice(3));
  const dryRun = args.includes('--dry-run'),
    short = args.includes('--short');
  if (operation === 'seed' && config.NODE_ENV !== 'development') {
    log.error('Flash sale seeding requires development mode.');
    process.exitCode = 1;
    return;
  }
  if (short && operation !== 'seed') throw Error('Unsupported option');
  const db = await connectDatabase(config.MONGODB_URI, log);
  try {
    if (!dryRun) {
      await initializeInventory(db);
      await initializeSales(db);
    }
    const result =
      operation === 'seed' ? await seed(db, dryRun, short) : await lifecycle(db)(dryRun);
    log.info(result, 'Flash sale ' + operation);
    if (result.failed) process.exitCode = 1;
  } finally {
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  log.error(
    { code: error instanceof AppError ? error.code : 'UNAVAILABLE' },
    'Check arguments, database, configuration and administrator for seeding.',
  );
  process.exitCode = 1;
});
