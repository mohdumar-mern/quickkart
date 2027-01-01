import { z } from 'zod';

export const maxInt = 2147483647;
const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => value.isWellFormed() && !value.includes('\0'));

const image = z
  .string()
  .trim()
  .max(2048)
  .regex(/^https:\/\/[^/\s\\]/i)
  .refine((value) => !/[\s\\]/.test(value))
  .pipe(z.url({ protocol: /^https$/, normalize: true }))
  .refine((value) => {
    const url = new URL(value);
    return !url.username && !url.password && value.length <= 2048;
  });

const editable = z.strictObject({
  name: text(120),
  description: text(4000).nullable(),
  category: text(80).nullable(),
  brand: text(80).nullable(),
  priceMinor: z.int().positive().max(maxInt),
  images: z
    .array(image)
    .max(8)
    .refine((urls) => new Set(urls).size === urls.length),
});

export const newProduct = editable.extend({
  sku: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9-]{1,40}$/)
    .toUpperCase(),
  currency: z.literal('INR').default('INR'),
  description: editable.shape.description.default(null),
  category: editable.shape.category.default(null),
  brand: editable.shape.brand.default(null),
  images: editable.shape.images.default([]),
});
export const editProduct = editable.partial().refine((value) => Object.keys(value).length > 0);
export const productId = z.string().regex(/^[a-fA-F0-9]{24}$/);
export const empty = z.strictObject({});
export type NewProduct = z.infer<typeof newProduct>;
export type ProductEdit = z.infer<typeof editProduct>;

const integer = (max: number) =>
  z
    .string()
    .regex(/^[1-9]\d*$/)
    .transform(Number)
    .pipe(z.int().max(max));
const filters = z.strictObject({
  page: integer(1000).default(1),
  limit: integer(100).default(20),
  q: text(120).optional(),
  search: text(120).optional(),
  category: text(80).optional(),
  brand: text(80).optional(),
  minPrice: integer(maxInt).optional(),
  maxPrice: integer(maxInt).optional(),
  sortBy: z.enum(['name', 'createdAt', 'price']).default('name'),
  sortOrder: z.enum(['asc', 'desc']).default('asc'),
});
export type ProductQuery = z.infer<typeof filters>;
function validFilters(query: ProductQuery) {
  return !(query.search && query.q) && (query.minPrice ?? 1) <= (query.maxPrice ?? maxInt);
}
export const publicQuery = filters.refine(validFilters);
export const adminQuery = filters
  .extend({
    status: z.enum(['ACTIVE', 'ARCHIVED', 'ALL']).default('ALL'),
  })
  .refine(validFilters);
export type AdminQuery = z.infer<typeof adminQuery>;

export function key(value: string) {
  return value.normalize('NFC').toLowerCase();
}

export function prefix(value: string) {
  return new RegExp('^' + key(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
}
