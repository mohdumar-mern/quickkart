import { mongo, Types, type Connection, type QueryFilter } from 'mongoose';
import { AppError } from '../../common/errors/app-error';
import { productModel, type Product } from './product.model';
import {
  publicProduct,
  adminProduct,
  publicFields,
  adminFields,
  type PublicProduct,
  type AdminProduct,
} from './product.mapper';
import {
  maxInt,
  newProduct,
  type NewProduct,
  type ProductEdit,
  type ProductQuery,
  type AdminQuery,
} from './product.validation';

function key(value: string) {
  return value.normalize('NFC').toLowerCase();
}

function searchFields({ name, sku, brand, category }: NewProduct) {
  const nameKey = key(name);
  const categoryKey = category && key(category);
  const brandKey = brand && key(brand);
  const values = [nameKey, key(sku), brandKey ?? '', categoryKey ?? ''];
  const searchKeys = [
    ...new Set(values.flatMap((value) => [value, ...value.split(/\s+/)]).filter(Boolean)),
  ];
  return { nameKey, brandKey, categoryKey, searchKeys };
}

function prefix(value: string) {
  return new RegExp('^' + key(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
}

const sortFields = { name: 'nameKey', price: 'priceMinor', createdAt: 'createdAt' } as const;
function filter(query: ProductQuery, status: AdminQuery['status']): QueryFilter<Product> {
  const { category, brand, minPrice, maxPrice, q, search } = query;
  return {
    ...(status !== 'ALL' && { status }),
    ...(category && { categoryKey: key(category) }),
    ...(brand && { brandKey: key(brand) }),
    ...(q && { nameKey: prefix(q) }),
    ...(search && { searchKeys: prefix(search) }),
    ...((minPrice || maxPrice) && {
      priceMinor: {
        ...(minPrice && { $gte: minPrice }),
        ...(maxPrice && { $lte: maxPrice }),
      },
    }),
  };
}

interface Page<T> {
  data: T[];
  meta: { page: number; limit: number; hasNext: boolean };
}

function missing() {
  return new AppError(404, 'NOT_FOUND', 'Product not found.');
}
function archived() {
  return new AppError(409, 'PRODUCT_ARCHIVED', 'Restore the product before editing.');
}
function conflict() {
  return new AppError(409, 'PRODUCT_CONFLICT', 'Product changed. Reload before retrying.');
}

export async function createProducts(db: Connection) {
  const Product = await productModel(db);

  async function create(input: NewProduct, adminId: string): Promise<AdminProduct> {
    const _id = new Types.ObjectId();
    const base = key(input.name)
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
    const slug = (base || 'product') + '-' + _id.toHexString();
    try {
      const product = await Product.create({
        _id,
        ...input,
        ...searchFields(input),
        slug,
        createdBy: adminId,
        updatedBy: adminId,
      });
      return adminProduct(product);
    } catch (error) {
      if (error instanceof mongo.MongoServerError && error.code === 11000) {
        const pattern: unknown = error.keyPattern;
        if (pattern && typeof pattern === 'object') {
          if ('sku' in pattern)
            throw new AppError(409, 'SKU_TAKEN', 'This SKU is already registered.');
          if ('slug' in pattern)
            throw new AppError(409, 'SLUG_TAKEN', 'Product slug already in use.');
        }
      }
      throw error;
    }
  }

  async function update(id: string, changes: ProductEdit, adminId: string): Promise<AdminProduct> {
    const current = await Product.findById(id).lean();
    if (!current) throw missing();
    if (current.status === 'ARCHIVED') throw archived();
    if (current.revision >= maxInt) throw conflict();
    const { name, sku, brand, category, description, priceMinor, currency, images } = current;
    const merged = newProduct.parse({
      name,
      sku,
      brand,
      category,
      description,
      priceMinor,
      currency,
      images,
      ...changes,
    });
    const result = await Product.findOneAndUpdate(
      { _id: id, status: 'ACTIVE', revision: current.revision },
      { $set: { ...changes, ...searchFields(merged), updatedBy: adminId }, $inc: { revision: 1 } },
      { returnDocument: 'after', runValidators: true },
    ).lean();
    if (!result) {
      if (await Product.exists({ _id: id, status: 'ARCHIVED' })) throw archived();
      throw conflict();
    }
    return adminProduct(result);
  }

  async function transition(
    id: string,
    status: AdminProduct['status'],
    adminId: string,
  ): Promise<AdminProduct> {
    const archive = status === 'ARCHIVED';
    const result = await Product.findOneAndUpdate(
      { _id: id, status: archive ? 'ACTIVE' : 'ARCHIVED', revision: { $lt: maxInt } },
      {
        $set: { status, archivedAt: archive ? new Date() : null, updatedBy: adminId },
        $inc: { revision: 1 },
      },
      { returnDocument: 'after', runValidators: true },
    ).lean();
    if (result) return adminProduct(result);
    const current = await Product.findById(id).select(adminFields).lean();
    if (!current) throw missing();
    if (current.status !== status) throw conflict();
    return adminProduct(current);
  }

  async function detail(id: string): Promise<PublicProduct> {
    const product = await Product.findOne({ _id: id, status: 'ACTIVE' })
      .select(publicFields)
      .lean();
    if (!product) throw missing();
    return publicProduct(product);
  }

  async function list<T>(
    query: ProductQuery,
    status: AdminQuery['status'],
    fields: string,
    map: (value: Product) => T,
  ): Promise<Page<T>> {
    const { page, limit, sortBy, sortOrder } = query;
    const direction = sortOrder === 'asc' ? 1 : -1;
    const rows = await Product.find(filter(query, status))
      .select(fields)
      .sort({ [sortFields[sortBy]]: direction, _id: direction })
      .skip((page - 1) * limit)
      .limit(limit + 1)
      .lean();
    return {
      data: rows.slice(0, limit).map(map),
      meta: { page, limit, hasNext: rows.length > limit },
    };
  }

  return {
    create,
    update,
    transition,
    detail,
    listPublic: (query: ProductQuery) => list(query, 'ACTIVE', publicFields, publicProduct),
    listAdmin: (query: AdminQuery) => list(query, query.status, adminFields, adminProduct),
  };
}
export type Products = Awaited<ReturnType<typeof createProducts>>;
