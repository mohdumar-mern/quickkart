import { Types, type Connection } from 'mongoose';
import { catalogCollection } from '../products/product.inventory';
import { bucketCollection, inconsistent } from '../inventory/inventory.service';
import { sales, type Sale } from './flash-sale.model';
import { canReserve, effectiveStatus } from './flash-sale.policy';
import { configuration, missingSale } from './flash-sale.service';
import type { SaleQuery } from './flash-sale.validation';

type Joined = Sale & {
  product: { name: string; images: string[] };
  stock?: {
    available: number;
    reserved: number;
    sold: number;
    productId: Types.ObjectId;
    saleId: Types.ObjectId;
  };
};
export function originalView(s: {
  id: string;
  productId: string;
  startsAt: string;
  endsAt: string;
  salePriceMinor: number;
  allocatedQuantity: number;
  status: string;
  available: number;
}) {
  return {
    id: s.id,
    productId: s.productId,
    startsAt: s.startsAt,
    endsAt: s.endsAt,
    priceMinor: s.salePriceMinor,
    allocation: s.allocatedQuantity,
    state: s.status,
    available: s.available,
  };
}
function view(s: Joined, now: Date, admin: boolean, legacy: boolean) {
  const stock = s.stock;
  if (!stock || !s.productId.equals(stock.productId) || !s._id.equals(stock.saleId))
    throw inconsistent();
  const { available, reserved, sold } = stock;
  if (available + sold + reserved + s.returned !== s.allocation) throw inconsistent();
  const status = effectiveStatus(s, now);
  const base = {
    ...configuration(s),
    status,
    productName: s.product.name,
    images: s.product.images,
    discountPercent: Math.floor(
      (100 * (s.originalPriceMinor - s.priceMinor)) / s.originalPriceMinor,
    ),
    serverTime: now.toISOString(),
  };
  if (legacy) return originalView({ ...base, allocatedQuantity: s.allocation, available });
  if (!admin) return { ...base, available: canReserve(s, available, now) };
  return {
    ...base,
    available,
    reserved,
    sold,
    returned: s.returned,
    allocatedQuantity: s.allocation,
    inventoryId: s.inventoryId.toHexString(),
    createdBy: s.createdBy.toHexString(),
    createdAt: s.createdAt.toISOString(),
    updatedAt: s.updatedAt.toISOString(),
    cancelledBy: s.cancelledBy?.toHexString() ?? null,
    cancelledAt: s.cancelledAt?.toISOString() ?? null,
    reason: s.cancelReason,
    activatedAt: s.activatedAt?.toISOString() ?? null,
    finalizedAt: s.finalizedAt?.toISOString() ?? null,
    settlement: s.finalizedAt ? 'SETTLED' : status === 'ENDED' ? 'PENDING' : 'OPEN',
  };
}
export async function readSales(
  db: Connection,
  query: SaleQuery,
  now: Date,
  admin: boolean,
  legacy: boolean,
  id?: string,
) {
  const { status, productId, page, limit, sortOrder } = query;
  const direction = sortOrder === 'desc' ? -1 : 1;
  const sort = 'sortBy' in query ? query.sortBy : 'startsAt';
  const filter = {
    ...(!admin || status ? { cancelledAt: status === 'CANCELLED' ? { $ne: null } : null } : {}),
    ...(id && { _id: new Types.ObjectId(id) }),
    ...(productId && { productId: new Types.ObjectId(productId) }),
    ...(status === 'SCHEDULED' && { startsAt: { $gt: now } }),
    ...(status === 'ACTIVE' && { startsAt: { $lte: now }, endsAt: { $gt: now } }),
    ...(status === 'ENDED' && { endsAt: { $lte: now } }),
  };
  const rows = await sales(db)
    .aggregate<Joined>(
      [
        { $match: filter },
        ...('sortBy' in query && (query.from || query.to)
          ? [
              {
                $match: {
                  startsAt: {
                    ...(query.from && { $gte: query.from }),
                    ...(query.to && { $lte: query.to }),
                  },
                },
              },
            ]
          : []),
        { $sort: { [sort]: direction, _id: direction } },
        {
          $lookup: {
            from: catalogCollection,
            localField: 'productId',
            foreignField: '_id',
            as: 'product',
            pipeline: [
              ...(!admin ? [{ $match: { status: 'ACTIVE' } }] : []),
              { $project: { name: 1, images: 1 } },
            ],
          },
        },
        { $unwind: '$product' },
        { $skip: (page - 1) * limit },
        { $limit: limit + 1 },
        {
          $lookup: {
            from: bucketCollection,
            localField: 'inventoryId',
            foreignField: '_id',
            as: 'stock',
            pipeline: [
              { $project: { productId: 1, saleId: 1, available: 1, reserved: 1, sold: 1 } },
            ],
          },
        },
        { $unwind: { path: '$stock', preserveNullAndEmptyArrays: true } },
        { $project: { createKey: 0, cancelKey: 0, seedId: 0 } },
      ],
      { readConcern: { level: 'snapshot' } },
    )
    .toArray();
  const data = rows.slice(0, limit).map((s) => view(s, now, admin, legacy));
  if (id) {
    if (!data[0]) throw missingSale();
    return { data: data[0] };
  }
  return { data, meta: { page, limit, hasNext: rows.length > limit } };
}
