import { prefix } from '../products/product.validation';
import { Types, type Connection } from 'mongoose';
import { AppError } from '../../common/errors/app-error';
import { catalogCollection, catalogEntry } from '../products/product.inventory';
import { inventoryStore, type Bucket } from './inventory.model';
import { missingInventory, movementView } from './inventory.service';
import type { History, Listing } from './inventory.validation';

function page<T>(rows: T[], { page, limit }: { page: number; limit: number }) {
  return { data: rows.slice(0, limit), meta: { page, limit, hasNext: rows.length > limit } };
}
function target({ productId, saleId }: { productId?: string; saleId?: string }) {
  return {
    ...(productId && { productId: new Types.ObjectId(productId) }),
    ...(saleId && { saleId: new Types.ObjectId(saleId) }),
  };
}

type JoinedBucket = Bucket & {
  product: { name: string; sku: string; status: 'ACTIVE' | 'ARCHIVED' };
};
function view(row: JoinedBucket) {
  return {
    id: row._id.toHexString(),
    productId: row.productId.toHexString(),
    saleId: row.saleId?.toHexString() ?? null,
    bucketType: row.saleId ? 'FLASH_SALE' : 'GENERAL',
    name: row.product.name,
    sku: row.product.sku,
    status: row.product.status,
    available: row.available,
    reserved: row.reserved,
    sold: row.sold,
    revision: row.revision,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
const sorts = {
  id: '_id',
  name: 'product.nameKey',
  sku: 'product.sku',
  updatedAt: 'updatedAt',
  available: 'available',
};
const stock = { OUT: 0, LOW: { $gt: 0, $lte: 5 }, IN: { $gt: 0 } };

export async function listInventory(db: Connection, query: Listing, generalOnly = true) {
  const { search, status, sortBy, sortOrder, limit } = query;
  const direction = sortOrder === 'asc' ? 1 : -1;
  const order = { $sort: { [sorts[sortBy]]: direction, _id: direction } };
  const earlySort = sortBy !== 'name' && sortBy !== 'sku';
  const rows = await inventoryStore(db)
    .buckets.aggregate<JoinedBucket>([
      {
        $match: {
          ...target(query),
          ...(generalOnly && { saleId: null }),
          ...(query.stock && { available: stock[query.stock] }),
        },
      },
      ...(earlySort ? [order] : []),
      {
        $lookup: {
          from: catalogCollection,
          localField: 'productId',
          foreignField: '_id',
          as: 'product',
          pipeline: [
            {
              $match: {
                ...(status !== 'ALL' && { status }),
                ...(search && {
                  searchKeys: prefix(search),
                }),
              },
            },
            { $project: { name: 1, nameKey: 1, sku: 1, status: 1 } },
          ],
        },
      },
      { $unwind: '$product' },
      ...(earlySort ? [] : [order]),
      { $skip: (query.page - 1) * limit },
      { $limit: limit + 1 },
    ])
    .toArray();
  return page(rows.map(view), query);
}

export async function inventoryDetail(db: Connection, productId: string) {
  const result = await listInventory(db, {
    productId,
    page: 1,
    limit: 1,
    status: 'ALL',
    sortBy: 'id',
    sortOrder: 'asc',
  });
  if (result.data[0]) return result.data[0];
  if (!(await catalogEntry(db, new Types.ObjectId(productId))))
    throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product not found.');
  throw missingInventory();
}

export async function listMovements(db: Connection, query: History) {
  const { from, to, type, limit } = query;
  const eventFilter =
    type === 'STOCK_IN' || type === 'STOCK_OUT'
      ? { kind: 'ADJUST' as const, units: type === 'STOCK_IN' ? { $gt: 0 } : { $lt: 0 } }
      : type
        ? { kind: type }
        : {};
  const rows = await inventoryStore(db)
    .movements.find(
      {
        ...target(query),
        ...eventFilter,
        ...((from || to) && {
          createdAt: { ...(from && { $gte: from }), ...(to && { $lte: to }) },
        }),
      },
      { projection: { keyHash: 0 } },
    )
    .sort({ createdAt: -1, _id: -1 })
    .skip((query.page - 1) * limit)
    .limit(limit + 1)
    .toArray();
  return page(rows.map(movementView), query);
}
