import { Types, type Connection, type ClientSession } from 'mongoose';
import { AppError } from '../../common/errors/app-error';
import { maxInt } from './product.validation';

interface CatalogRow {
  _id: Types.ObjectId;
  name: string;
  sku: string;
  status: 'ACTIVE' | 'ARCHIVED';
  revision: number;
  demoSeed?: boolean;
  createdBy: Types.ObjectId;
  priceMinor: number;
  brand: string | null;
  category: string | null;
}

export const catalogCollection = 'products';
function catalog(db: Connection) {
  return db.getClient().db(db.name).collection<CatalogRow>(catalogCollection);
}

export function catalogIds(db: Connection, session?: ClientSession) {
  return catalog(db)
    .find({}, { session, projection: { _id: 1 }, batchSize: 100 })
    .sort({ _id: 1 });
}

export async function catalogEntry(db: Connection, id: Types.ObjectId, session?: ClientSession) {
  return catalog(db).findOne(
    { _id: id },
    { session, projection: { _id: 1, status: 1, revision: 1 } },
  );
}

export async function demoCandidate(db: Connection, sku: string) {
  return catalog(db).findOne(
    { sku, status: 'ACTIVE' },
    {
      projection: {
        _id: 1,
        sku: 1,
        name: 1,
        demoSeed: 1,
        priceMinor: 1,
        brand: 1,
        category: 1,
        createdBy: 1,
      },
    },
  );
}

export async function guardAdjustment(
  db: Connection,
  productId: Types.ObjectId,
  session: ClientSession,
) {
  // A real write conflicts with archive even when the bucket is a different document.
  // Keep product edit timestamps and edit authorship unchanged.
  const result = await catalog(db).findOneAndUpdate(
    { _id: productId, status: 'ACTIVE', revision: { $lt: maxInt } },
    { $inc: { revision: 1 } },
    { session, returnDocument: 'after', projection: { _id: 1, priceMinor: 1, name: 1 } },
  );
  if (result) return result;
  const row = await catalogEntry(db, productId, session);
  if (!row) throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product not found.');
  if (row.status === 'ARCHIVED')
    throw new AppError(409, 'PRODUCT_ARCHIVED', 'Restore the product before adjusting stock.');
  throw new AppError(409, 'INVENTORY_LIMIT_EXCEEDED', 'Product revision limit reached.');
}
