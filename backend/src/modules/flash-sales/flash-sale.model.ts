import { isDeepStrictEqual } from 'node:util';
import { mongo, type Connection, type Types } from 'mongoose';

export interface Sale {
  _id: Types.ObjectId;
  productId: Types.ObjectId;
  inventoryId: Types.ObjectId;
  name: string;
  description: string | null;
  originalPriceMinor: number;
  priceMinor: number;
  currency: 'INR';
  allocation: number;
  startsAt: Date;
  endsAt: Date;
  createdAt: Date;
  updatedAt: Date;
  createdBy: Types.ObjectId;
  activatedAt: Date | null;
  cancelledBy: Types.ObjectId | null;
  cancelledAt: Date | null;
  cancelReason: string | null;
  finalizedAt: Date | null;
  returned: number;
  revision: number;
  createKey: string;
  cancelKey: string | null;
  seedId: string | null;
}
export function sales(db: Connection) {
  return db.getClient().db(db.name).collection<Sale>('flashSales');
}
const id = { bsonType: 'objectId' };
const date = { bsonType: 'date' };
const optionalDate = { bsonType: ['date', 'null'] };
const positive = { bsonType: 'int', minimum: 1 };
const count = { bsonType: 'int', minimum: 0 };
const fields = {
  _id: id,
  productId: id,
  inventoryId: id,
  name: { bsonType: 'string', minLength: 1, maxLength: 120 },
  description: { bsonType: ['string', 'null'], minLength: 1, maxLength: 1000 },
  originalPriceMinor: positive,
  priceMinor: positive,
  currency: { enum: ['INR'] },
  allocation: positive,
  returned: count,
  revision: count,
  startsAt: date,
  endsAt: date,
  createdAt: date,
  updatedAt: date,
  createdBy: id,
  activatedAt: optionalDate,
  cancelledBy: { bsonType: ['objectId', 'null'] },
  cancelledAt: optionalDate,
  cancelReason: { bsonType: ['string', 'null'], minLength: 1, maxLength: 200 },
  finalizedAt: optionalDate,
  createKey: { bsonType: 'string', pattern: '^[a-f0-9]{64}$' },
  cancelKey: { bsonType: ['string', 'null'], pattern: '^[a-f0-9]{64}$' },
  seedId: { bsonType: ['string', 'null'] },
};
export const day = 86400000;
export const validator = {
  $jsonSchema: {
    bsonType: 'object',
    required: Object.keys(fields),
    properties: fields,
    additionalProperties: false,
  },
  $expr: {
    $and: [
      { $lt: ['$createdAt', '$startsAt'] },
      { $lt: ['$startsAt', '$endsAt'] },
      { $lte: [{ $subtract: ['$startsAt', '$createdAt'] }, 180 * day] },
      { $lte: [{ $subtract: ['$endsAt', '$startsAt'] }, 30 * day] },
      { $lt: ['$priceMinor', '$originalPriceMinor'] },
      { $lte: ['$returned', '$allocation'] },
      {
        $or: [
          { $eq: ['$activatedAt', null] },
          { $and: [{ $gte: ['$activatedAt', '$startsAt'] }, { $lt: ['$activatedAt', '$endsAt'] }] },
        ],
      },
      {
        $cond: [
          { $eq: ['$cancelledAt', null] },
          {
            $and: [
              { $eq: ['$cancelKey', null] },
              { $eq: ['$cancelledBy', null] },
              { $eq: ['$cancelReason', null] },
              { $or: [{ $eq: ['$finalizedAt', null] }, { $gte: ['$finalizedAt', '$endsAt'] }] },
            ],
          },
          {
            $and: [
              { $lt: ['$cancelledAt', '$startsAt'] },
              { $ne: ['$cancelKey', null] },
              { $ne: ['$cancelledBy', null] },
              { $ne: ['$cancelReason', null] },
              { $eq: ['$activatedAt', null] },
              { $eq: ['$finalizedAt', '$cancelledAt'] },
              { $eq: ['$returned', '$allocation'] },
            ],
          },
        ],
      },
    ],
  },
};
export async function demoSlotTaken(db: Connection, seedId: string) {
  return Boolean(await sales(db).findOne({ seedId }, { projection: { _id: 1 } }));
}
export async function demoWindowOccupied(
  db: Connection,
  productId: Types.ObjectId,
  startsAt: Date,
  endsAt: Date,
) {
  return Boolean(
    await sales(db).findOne(
      { productId, cancelledAt: null, startsAt: { $lt: endsAt }, endsAt: { $gt: startsAt } },
      { projection: { _id: 1 } },
    ),
  );
}
export async function initializeSales(db: Connection): Promise<void> {
  const table = sales(db);
  try {
    await db.getClient().db(db.name).createCollection(table.collectionName, { validator });
  } catch (error) {
    if (!(error instanceof mongo.MongoServerError && error.code === 48)) throw error;
  }
  const options = await table.options();
  if (
    !isDeepStrictEqual(options.validator, validator) ||
    options.validationAction === 'warn' ||
    (options.validationLevel && options.validationLevel !== 'strict')
  )
    throw Error('Flash sale validator requires migration');
  await table.createIndexes([
    { key: { createdBy: 1, createKey: 1 }, unique: true },
    {
      key: { cancelledBy: 1, cancelKey: 1 },
      unique: true,
      partialFilterExpression: { cancelKey: { $type: 'string' } },
    },
    { key: { seedId: 1 }, unique: true, partialFilterExpression: { seedId: { $type: 'string' } } },
    { key: { productId: 1, cancelledAt: 1, endsAt: 1, startsAt: 1 } },
    { key: { startsAt: 1, _id: 1 } },
    {
      key: { startsAt: 1, _id: 1 },
      name: 'pending_activation',
      partialFilterExpression: { activatedAt: null, cancelledAt: null, finalizedAt: null },
    },
    {
      key: { endsAt: 1, _id: 1 },
      partialFilterExpression: { finalizedAt: null, cancelledAt: null },
    },
  ]);
}
