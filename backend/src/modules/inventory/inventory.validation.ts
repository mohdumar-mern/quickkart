import { z } from 'zod';
import { AppError } from '../../common/errors/app-error';
import { maxStock } from './inventory.model';

export const identifier = z
  .string()
  .regex(/^[a-fA-F0-9]{24}$/)
  .toLowerCase();
export const quantity = z.int().positive().max(maxStock);
export const reason = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((value) => value.isWellFormed() && !/\p{Cc}/u.test(value));
export const keySchema = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/);
export const signedAdjustment = z.strictObject({
  productId: identifier,
  units: z
    .int()
    .min(-maxStock)
    .max(maxStock)
    .refine((value) => value !== 0),
  reason,
});
export const adjustment = z.strictObject({
  type: z.enum(['STOCK_IN', 'STOCK_OUT']),
  quantity,
  reason,
});
export type Adjustment = z.infer<typeof signedAdjustment>;

export function parseAdjustment(body: unknown, productId?: unknown): Adjustment {
  if (productId === undefined) return signedAdjustment.parse(body);
  const parsed = adjustment.safeParse(body);
  if (!parsed.success) {
    if (parsed.error.issues.some((issue) => issue.path[0] === 'quantity'))
      throw new AppError(400, 'INVALID_QUANTITY', 'Use a positive int32 quantity.');
    throw new AppError(
      400,
      'INVALID_ADJUSTMENT',
      'Expected a stock direction, quantity and reason.',
    );
  }
  const { type, quantity: amount, reason } = parsed.data;
  return {
    productId: identifier.parse(productId),
    units: type === 'STOCK_IN' ? amount : -amount,
    reason,
  };
}

const integer = (max: number) =>
  z
    .string()
    .regex(/^[1-9]\d*$/)
    .transform(Number)
    .pipe(z.int().max(max));
const page = { page: integer(1000).default(1), limit: integer(100).default(20) };
const target = { productId: identifier.optional(), saleId: identifier.optional() };
export const listing = z.strictObject({
  ...page,
  ...target,
  search: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine((v) => v.isWellFormed() && !v.includes('\0'))
    .optional(),
  status: z.enum(['ACTIVE', 'ARCHIVED', 'ALL']).default('ALL'),
  stock: z.enum(['LOW', 'OUT', 'IN']).optional(),
  sortBy: z.enum(['id', 'available', 'updatedAt', 'name', 'sku']).default('id'),
  sortOrder: z.enum(['asc', 'desc']).default('asc'),
});
const date = z.iso.datetime().transform((v) => new Date(v));
export const history = z
  .strictObject({
    ...page,
    ...target,
    type: z
      .enum([
        'STOCK_IN',
        'STOCK_OUT',
        'RESERVE',
        'CANCEL',
        'EXPIRE',
        'CONFIRM',
        'ALLOCATE',
        'RETURN',
      ])
      .optional(),
    from: date.optional(),
    to: date.optional(),
  })
  .refine((v) => !v.from || !v.to || v.from <= v.to);

export type Listing = z.infer<typeof listing>;
export type History = z.infer<typeof history>;
export const reservation = z.strictObject({
  productId: identifier,
  saleId: identifier,
  orderId: identifier,
  quantity,
});
export type Reservation = z.infer<typeof reservation>;
