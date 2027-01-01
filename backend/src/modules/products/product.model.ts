import { isDeepStrictEqual } from 'node:util';
import { Schema, type Connection, type InferSchemaType, type Types } from 'mongoose';
import { maxInt } from './product.validation';

const schema = new Schema(
  {
    demoSeed: { type: Boolean, immutable: true },
    sku: { type: String, required: true, immutable: true, match: /^[A-Z0-9-]{1,40}$/ },
    slug: { type: String, required: true, immutable: true },
    name: { type: String, required: true, maxlength: 120 },
    nameKey: { type: String, required: true },
    description: { type: String, default: null, maxlength: 4000 },
    category: { type: String, default: null, maxlength: 80 },
    categoryKey: { type: String, default: null },
    brand: { type: String, default: null, maxlength: 80 },
    brandKey: { type: String, default: null },
    searchKeys: { type: [String], required: true },
    priceMinor: {
      type: Number,
      required: true,
      min: 1,
      max: maxInt,
      validate: Number.isSafeInteger,
    },
    currency: { type: String, required: true, immutable: true, enum: ['INR'] },
    images: { type: [String], required: true },
    status: {
      type: String,
      required: true,
      enum: ['ACTIVE', 'ARCHIVED'] as const,
      default: 'ACTIVE',
    },
    archivedAt: { type: Date, default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true, immutable: true },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    revision: { type: Number, required: true, min: 0, max: maxInt, default: 0 },
  },
  {
    collection: 'products',
    timestamps: true,
    versionKey: false,
    strict: 'throw',
    autoCreate: false,
  },
);

schema.index({ sku: 1 }, { unique: true });
schema.index({ slug: 1 }, { unique: true });
schema.index({ status: 1, nameKey: 1, _id: 1 });
schema.index({ status: 1, createdAt: 1, _id: 1 });
schema.index({ status: 1, priceMinor: 1, _id: 1 });
schema.index({ status: 1, categoryKey: 1, nameKey: 1, _id: 1 });
schema.index({ status: 1, brandKey: 1, nameKey: 1, _id: 1 });
schema.index({ status: 1, searchKeys: 1 });

export type Product = InferSchemaType<typeof schema> & { _id: Types.ObjectId };

// Check the resulting document even for atomic updates ($inc bypasses Mongoose validators).
const validator = {
  $jsonSchema: {
    bsonType: 'object',
    required: [
      'sku',
      'slug',
      'name',
      'nameKey',
      'priceMinor',
      'currency',
      'status',
      'archivedAt',
      'revision',
      'createdBy',
      'updatedBy',
      'createdAt',
      'updatedAt',
      'images',
      'searchKeys',
    ],
    properties: {
      sku: { bsonType: 'string', pattern: '^[A-Z0-9-]{1,40}$' },
      slug: { bsonType: 'string', minLength: 1 },
      name: { bsonType: 'string', minLength: 1, maxLength: 120 },
      priceMinor: { bsonType: 'int', minimum: 1 },
      revision: { bsonType: 'int', minimum: 0 },
      currency: { enum: ['INR'] },
      createdBy: { bsonType: 'objectId' },
      updatedBy: { bsonType: 'objectId' },
      createdAt: { bsonType: 'date' },
      updatedAt: { bsonType: 'date' },
      images: {
        bsonType: 'array',
        maxItems: 8,
        uniqueItems: true,
        items: { bsonType: 'string', pattern: '^https://', maxLength: 2048 },
      },
      searchKeys: { bsonType: 'array', items: { bsonType: 'string' } },
    },
    oneOf: [
      { properties: { status: { enum: ['ACTIVE'] }, archivedAt: { bsonType: 'null' } } },
      { properties: { status: { enum: ['ARCHIVED'] }, archivedAt: { bsonType: 'date' } } },
    ],
  },
};

export async function productModel(db: Connection) {
  const Product = db.model('Product', schema);
  await Product.createCollection({ validator });
  // createCollection alone cannot upgrade an existing collection.
  const options = await Product.collection.options();
  if (
    !isDeepStrictEqual(options.validator, validator) ||
    options.validationAction === 'warn' ||
    (options.validationLevel && options.validationLevel !== 'strict')
  ) {
    throw new Error('Product validation settings require migration');
  }
  await Product.createIndexes();
  return Product;
}
