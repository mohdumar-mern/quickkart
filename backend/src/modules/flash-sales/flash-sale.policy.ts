import { type ClientSession, type Connection, type Types } from 'mongoose';
import { AppError } from '../../common/errors/app-error';
import { sales, type Sale } from './flash-sale.model';

export type Clock = () => Date;
export const serverTime: Clock = () => new Date();
type Window = Pick<Sale, 'startsAt' | 'endsAt' | 'cancelledAt'>;
export function effectiveStatus(
  sale: Window,
  now: Date,
): 'SCHEDULED' | 'ACTIVE' | 'ENDED' | 'CANCELLED' {
  if (sale.cancelledAt) return 'CANCELLED';
  if (now < sale.startsAt) return 'SCHEDULED';
  return now < sale.endsAt ? 'ACTIVE' : 'ENDED';
}
export function canReserve(sale: Window, available: number, now: Date): boolean {
  return effectiveStatus(sale, now) === 'ACTIVE' && available > 0;
}
export async function checkProductSales(
  db: Connection,
  session: ClientSession,
  productId: Types.ObjectId,
  archive: boolean,
  now: Date,
) {
  const filter = { productId, cancelledAt: null };
  if (
    await sales(db).findOne(
      { ...filter, endsAt: { $gt: now } },
      { session, projection: { _id: 1 } },
    )
  )
    throw new AppError(409, 'PRODUCT_IN_USE', 'A scheduled or active sale prevents this change.');
  if (
    archive &&
    (await sales(db).findOne({ ...filter, finalizedAt: null }, { session, projection: { _id: 1 } }))
  )
    throw new AppError(
      409,
      'FLASH_SALE_SETTLEMENT_PENDING',
      'Settle ended sales before archiving.',
    );
}

// A late release and a sweep must write the same sale even when the sweep
// sees zero available. A released unit reopens settlement until the next scan.
export async function recordRelease(
  db: Connection,
  session: ClientSession,
  saleId: Types.ObjectId,
) {
  await sales(db).updateOne(
    { _id: saleId, cancelledAt: null },
    { $set: { finalizedAt: null, updatedAt: new Date() }, $inc: { revision: 1 } },
    { session },
  );
}

export function auditSales(db: Connection, session: ClientSession) {
  return sales(db)
    .find({}, { session, batchSize: 100, projection: { createKey: 0, cancelKey: 0 } })
    .sort({ _id: 1 });
}
export async function hasSale(
  db: Connection,
  session: ClientSession,
  saleId: Types.ObjectId,
  productId: Types.ObjectId,
) {
  return Boolean(
    await sales(db).findOne({ _id: saleId, productId }, { session, projection: { _id: 1 } }),
  );
}
