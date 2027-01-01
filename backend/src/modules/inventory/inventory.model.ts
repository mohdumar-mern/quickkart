import { isDeepStrictEqual } from 'node:util';
import { mongo, type Connection, type Types } from 'mongoose';

export const maxStock = 2147483647;
export interface Balance {
  available: number;
  reserved: number;
  sold: number;
}

export interface Bucket extends Balance {
  _id: Types.ObjectId;
  productId: Types.ObjectId;
  saleId: Types.ObjectId | null;
  revision: number;
  createdAt: Date;
  updatedAt: Date;
}

export type ReservationKind = 'RESERVE' | 'CANCEL' | 'CONFIRM' | 'EXPIRE';
export interface Movement {
  _id: Types.ObjectId;
  inventoryId: Types.ObjectId;
  productId: Types.ObjectId;
  saleId: Types.ObjectId | null;
  orderId: Types.ObjectId | null;
  adminId: Types.ObjectId | null;
  kind: 'ADJUST' | ReservationKind | 'ALLOCATE' | 'RETURN';
  transferId?: Types.ObjectId;
  peerInventoryId?: Types.ObjectId;
  transferSaleId?: Types.ObjectId;
  units: number;
  reason: string | null;
  keyHash: string | null;
  revision: number;
  balanceBefore: Balance;
  balanceAfter: Balance;
  createdAt: Date;
}

const id = { bsonType: 'objectId' };
const nullableId = { bsonType: ['objectId', 'null'] };
const instant = { bsonType: 'date' };
const counter = { bsonType: 'int', minimum: 0, maximum: maxStock };
const counts = { available: counter, reserved: counter, sold: counter };
function shape(properties: mongo.Document) {
  return {
    bsonType: 'object',
    required: Object.keys(properties),
    properties,
    additionalProperties: false,
  };
}

const bucketValidator = {
  $jsonSchema: shape({
    _id: id,
    productId: id,
    saleId: nullableId,
    ...counts,
    revision: counter,
    createdAt: instant,
    updatedAt: instant,
  }),
  $or: [{ saleId: null, reserved: 0, sold: 0 }, { saleId: { $type: 'objectId' } }],
  $expr: { $lte: [{ $add: ['$available', '$reserved', '$sold'] }, maxStock] },
};

const balance = shape(counts);
const originalMovementValidator = {
  $jsonSchema: shape({
    _id: id,
    inventoryId: id,
    productId: id,
    saleId: nullableId,
    orderId: nullableId,
    adminId: nullableId,
    kind: { enum: ['ADJUST', 'RESERVE', 'CONFIRM', 'CANCEL', 'EXPIRE'] },
    units: { bsonType: 'int', minimum: -maxStock, maximum: maxStock },
    reason: { bsonType: ['string', 'null'], minLength: 1, maxLength: 200 },
    keyHash: { bsonType: ['string', 'null'], pattern: '^[a-f0-9]{64}$' },
    revision: { ...counter, minimum: 1 },
    balanceBefore: balance,
    balanceAfter: balance,
    createdAt: instant,
  }),
  $or: [
    {
      kind: 'ADJUST',
      saleId: null,
      orderId: null,
      adminId: { $type: 'objectId' },
      reason: { $type: 'string' },
      keyHash: { $type: 'string' },
      'balanceBefore.reserved': 0,
      'balanceBefore.sold': 0,
      units: { $ne: 0 },
    },
    {
      kind: { $in: ['RESERVE', 'CONFIRM', 'CANCEL', 'EXPIRE'] },
      saleId: { $type: 'objectId' },
      orderId: { $type: 'objectId' },
      adminId: null,
      reason: null,
      keyHash: null,
      units: { $gt: 0 },
    },
  ],
  $expr: {
    $and: [
      {
        $eq: [
          '$balanceAfter.available',
          {
            $add: [
              '$balanceBefore.available',
              {
                $switch: {
                  branches: [
                    { case: { $eq: ['$kind', 'RESERVE'] }, then: { $multiply: [-1, '$units'] } },
                    { case: { $eq: ['$kind', 'CONFIRM'] }, then: 0 },
                  ],
                  default: '$units',
                },
              },
            ],
          },
        ],
      },
      {
        $eq: [
          '$balanceAfter.sold',
          {
            $add: ['$balanceBefore.sold', { $cond: [{ $eq: ['$kind', 'CONFIRM'] }, '$units', 0] }],
          },
        ],
      },
      {
        $eq: [
          { $add: ['$balanceAfter.available', '$balanceAfter.reserved', '$balanceAfter.sold'] },
          {
            $add: [
              '$balanceBefore.available',
              '$balanceBefore.reserved',
              '$balanceBefore.sold',
              { $cond: [{ $eq: ['$kind', 'ADJUST'] }, '$units', 0] },
            ],
          },
        ],
      },
    ],
  },
};

// Keep the original validator intact for existing ledgers and recognize only that
// exact predecessor when upgrading the collection without rewriting its records.
const movementValidator = {
  $or: [
    originalMovementValidator,
    {
      $jsonSchema: shape({
        ...originalMovementValidator.$jsonSchema.properties,
        kind: { enum: ['ALLOCATE', 'RETURN'] },
        transferId: id,
        peerInventoryId: id,
        transferSaleId: id,
      }),
      keyHash: null,
      reason: null,
      orderId: null,
      $expr: {
        $and: [
          { $ne: ['$inventoryId', '$peerInventoryId'] },
          { $eq: ['$balanceBefore.sold', '$balanceAfter.sold'] },
          { $eq: ['$balanceBefore.reserved', '$balanceAfter.reserved'] },
          { $eq: [{ $add: ['$balanceBefore.available', '$units'] }, '$balanceAfter.available'] },
          {
            $or: [
              {
                $and: [
                  { $eq: ['$saleId', null] },
                  { $eq: ['$balanceBefore.reserved', 0] },
                  { $eq: ['$balanceBefore.sold', 0] },
                ],
              },
              { $eq: ['$saleId', '$transferSaleId'] },
            ],
          },
          {
            $cond: [
              { $eq: ['$kind', 'ALLOCATE'] },
              {
                $and: [
                  { $ne: ['$adminId', null] },
                  {
                    $cond: [
                      { $eq: ['$saleId', null] },
                      { $lt: ['$units', 0] },
                      { $gt: ['$units', 0] },
                    ],
                  },
                ],
              },
              {
                $cond: [{ $eq: ['$saleId', null] }, { $gt: ['$units', 0] }, { $lt: ['$units', 0] }],
              },
            ],
          },
        ],
      },
    },
  ],
};

// Use the connection's typed native collections for guarded writes and streaming reads.
// Opening handles has no side effects, including for dry runs and reconciliation.
export function inventoryStore(db: Connection) {
  const database = db.getClient().db(db.name);
  return {
    buckets: database.collection<Bucket>('inventory'),
    movements: database.collection<Movement>('inventoryMovements'),
  };
}

export async function initializeInventory(db: Connection): Promise<void> {
  const database = db.getClient().db(db.name);
  const { buckets, movements } = inventoryStore(db);
  for (const [collection, validator] of [
    [buckets, bucketValidator],
    [movements, movementValidator],
  ] as const) {
    try {
      await database.createCollection(collection.collectionName, { validator });
    } catch (error) {
      if (!(error instanceof mongo.MongoServerError && error.code === 48)) throw error;
    }
    let options = await collection.options();
    if (
      collection.collectionName === movements.collectionName &&
      isDeepStrictEqual(options.validator, originalMovementValidator) &&
      options.validationAction !== 'warn' &&
      (!options.validationLevel || options.validationLevel === 'strict')
    ) {
      await database.command({ collMod: movements.collectionName, validator: movementValidator });
      options = await collection.options();
    }
    if (
      !isDeepStrictEqual(options.validator, validator) ||
      options.validationAction === 'warn' ||
      (options.validationLevel && options.validationLevel !== 'strict')
    ) {
      throw new Error('Inventory validator requires migration');
    }
  }
  await buckets.createIndexes([
    { key: { productId: 1, saleId: 1 }, unique: true },
    {
      key: { saleId: 1 },
      unique: true,
      partialFilterExpression: { saleId: { $type: 'objectId' } },
    },
    { key: { available: 1, _id: 1 }, partialFilterExpression: { saleId: null } },
  ]);
  await movements.createIndexes([
    { key: { inventoryId: 1, revision: 1 }, unique: true },
    {
      key: { transferId: 1, inventoryId: 1 },
      unique: true,
      partialFilterExpression: { transferId: { $type: 'objectId' } },
    },
    {
      key: { transferSaleId: 1, kind: 1, inventoryId: 1 },
      unique: true,
      partialFilterExpression: { kind: 'ALLOCATE' },
    },
    { key: { productId: 1, createdAt: -1, _id: -1 } },
    {
      key: { adminId: 1, kind: 1, keyHash: 1 },
      unique: true,
      partialFilterExpression: { kind: 'ADJUST' },
    },
    {
      key: { orderId: 1, kind: 1 },
      unique: true,
      partialFilterExpression: { orderId: { $type: 'objectId' } },
    },
    {
      key: { orderId: 1 },
      unique: true,
      partialFilterExpression: { kind: { $in: ['CANCEL', 'CONFIRM', 'EXPIRE'] } },
    },
  ]);
}
