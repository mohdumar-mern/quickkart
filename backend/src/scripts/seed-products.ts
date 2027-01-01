import { AppError } from '../common/errors/app-error';
import { parseConfig } from '../config/env';
import { connectDatabase } from '../infrastructure/database/mongodb';
import { createLogger } from '../infrastructure/logger/logger';
import { credentials } from '../modules/auth/auth.validation';
import { createProducts } from '../modules/products/product.service';
import { newProduct } from '../modules/products/product.validation';
import { createUsers } from '../modules/users/user.service';
import { catalog } from './demo-catalog';

const logger = createLogger({ NODE_ENV: 'production', LOG_LEVEL: 'info' });

async function main() {
  const config = parseConfig(process.env);
  if (config.NODE_ENV !== 'development') {
    logger.error('Product seeding is restricted to development.');
    process.exitCode = 1;
    return;
  }
  const email = credentials.shape.email.parse(process.env.ADMIN_EMAIL);
  const db = await connectDatabase(config.MONGODB_URI, logger);
  try {
    const users = await createUsers(db);
    const adminId = await users.activeAdminId(email);
    const products = await createProducts(db);
    let inserted = 0;
    for (const [code, category, brand, model, priceMinor] of catalog) {
      const input = newProduct.parse({
        sku: 'DEMO-' + code,
        name: brand + ' ' + model,
        category,
        brand,
        priceMinor,
      });
      try {
        await products.create(input, adminId, true);
        inserted++;
      } catch (error) {
        if (!(error instanceof AppError && error.code === 'SKU_TAKEN')) throw error;
      }
    }
    logger.info({ inserted, skipped: catalog.length - inserted }, 'Product seed completed');
  } finally {
    await db.destroy();
  }
}

void main().catch((error: unknown) => {
  logger.error(
    error instanceof AppError && error.code === 'NOT_FOUND'
      ? 'No active administrator for ADMIN_EMAIL.'
      : 'Product seed failed. Check configuration, ADMIN_EMAIL and database availability.',
  );
  process.exitCode = 1;
});
