import { AppError } from '../common/errors/app-error';
import { parseConfig } from '../config/env';
import { connectDatabase } from '../infrastructure/database/mongodb';
import { createLogger } from '../infrastructure/logger/logger';
import { credentials } from '../modules/auth/auth.validation';
import { createProducts } from '../modules/products/product.service';
import { newProduct } from '../modules/products/product.validation';
import { createUsers } from '../modules/users/user.service';

const logger = createLogger({ NODE_ENV: 'production', LOG_LEVEL: 'info' });
// Fixed identifiers keep the fixture independent of row order. Prices are illustrative paise.
const catalog: [string, string, string, string, number][] = [
  ['IP16', 'Smartphones', 'Apple', 'iPhone 16 128GB', 6999900],
  ['S24', 'Smartphones', 'Samsung', 'Galaxy S24 256GB', 5999900],
  ['PIX9', 'Smartphones', 'Google', 'Pixel 9', 5999900],
  ['NORD4', 'Smartphones', 'OnePlus', 'Nord 4', 2999900],
  ['NOTE13', 'Smartphones', 'Redmi', 'Note 13 Pro', 2499900],
  ['MBA13', 'Laptops', 'Apple', 'MacBook Air 13 M3', 9999900],
  ['IDEA5', 'Laptops', 'Lenovo', 'IdeaPad Slim 5', 6499900],
  ['XPS13', 'Laptops', 'Dell', 'XPS 13', 12999000],
  ['VIVO15', 'Laptops', 'Asus', 'Vivobook 15', 4499900],
  ['PAV14', 'Laptops', 'HP', 'Pavilion 14', 6499900],
  ['XM5', 'Headphones', 'Sony', 'WH-1000XM5', 2999900],
  ['QC', 'Headphones', 'Bose', 'QuietComfort', 2499900],
  ['T520', 'Headphones', 'JBL', 'Tune 520BT', 399900],
  ['HD450', 'Headphones', 'Sennheiser', 'HD 450BT', 999900],
  ['R450', 'Headphones', 'boAt', 'Rockerz 450', 149900],
  ['U27', 'Monitors', 'Dell', 'UltraSharp 27', 4199900],
  ['ODG5', 'Monitors', 'Samsung', 'Odyssey G5', 2499900],
  ['UG24', 'Monitors', 'LG', 'UltraGear 24', 1399900],
  ['GW24', 'Monitors', 'BenQ', 'GW2480', 999900],
  ['VG27', 'Monitors', 'Asus', 'TUF Gaming VG27', 2499900],
  ['K380', 'Keyboards', 'Logitech', 'K380 Bluetooth', 299900],
  ['K2', 'Keyboards', 'Keychron', 'K2 Wireless', 799900],
  ['MXKEYS', 'Keyboards', 'Logitech', 'MX Keys Mini', 999900],
  ['HUNTS', 'Keyboards', 'Razer', 'Huntsman Mini', 799900],
  ['ALLOY', 'Keyboards', 'HyperX', 'Alloy Origins', 899900],
  ['G102', 'Gaming accessories', 'Logitech', 'G102 Mouse', 149900],
  ['DA2', 'Gaming accessories', 'Razer', 'DeathAdder V2 Mouse', 299900],
  ['DS5', 'Gaming accessories', 'Sony', 'DualSense Controller', 599900],
  ['XBOX', 'Gaming accessories', 'Microsoft', 'Xbox Wireless Controller', 549900],
  ['QCK', 'Gaming accessories', 'SteelSeries', 'QcK Mouse Pad', 119900],
];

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
        await products.create(input, adminId);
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
