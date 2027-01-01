import { z } from 'zod';
import { AppError } from '../../common/errors/app-error';
import { identifier, quantity, reason } from '../inventory/inventory.validation';

const instant = z.iso
  .datetime()
  .regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/)
  .transform((s) => new Date(s));
const label = (limit: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(limit)
    .refine((s) => s.isWellFormed() && !/\p{Cc}/u.test(s));
const common = { productId: identifier, startsAt: instant, endsAt: instant };
const request = z.strictObject({
  ...common,
  name: label(120),
  description: label(1000).nullable().default(null),
  salePriceMinor: quantity,
  allocatedQuantity: quantity,
});
const original = z
  .strictObject({ ...common, priceMinor: quantity, allocation: quantity })
  .transform(({ priceMinor, allocation, ...rest }) => ({
    ...rest,
    name: 'Flash sale',
    description: null,
    salePriceMinor: priceMinor,
    allocatedQuantity: allocation,
  }));
export type SaleInput = z.output<typeof request>;
export function parseSale(body: unknown, legacy = false): SaleInput {
  const result = (legacy ? original : request).safeParse(body);
  if (result.success) return result.data;
  const field = result.error.issues[0]?.path[0];
  if (field === 'priceMinor' || field === 'salePriceMinor')
    throw new AppError(400, 'FLASH_SALE_INVALID_PRICE', 'Use a positive int32 price in paise.');
  if (field === 'allocation' || field === 'allocatedQuantity')
    throw new AppError(400, 'FLASH_SALE_INVALID_QUANTITY', 'Use a positive int32 allocation.');
  if (field === 'startsAt' || field === 'endsAt') throw invalidTime();
  throw result.error;
}
export function invalidTime() {
  return new AppError(
    400,
    'FLASH_SALE_INVALID_TIME_RANGE',
    'Use a future UTC start within 180 days and a positive duration up to 30 days.',
  );
}
export const cancellation = z.strictObject({ reason });
const page = (max: number) =>
  z
    .string()
    .regex(/^[1-9]\d*$/)
    .transform(Number)
    .pipe(z.int().max(max));
const paging = {
  productId: identifier.optional(),
  page: page(1000).default(1),
  limit: page(100).default(20),
};
const publicState = z.enum(['SCHEDULED', 'ACTIVE', 'ENDED']);
const sortOrder = z.enum(['asc', 'desc']).default('asc');
export const publicList = z.strictObject({ ...paging, status: publicState.optional(), sortOrder });
export const originalList = z
  .strictObject({ ...paging, state: publicState.optional() })
  .transform(({ state, ...rest }) => ({ ...rest, status: state, sortOrder: 'asc' as const }));
export const adminList = z
  .strictObject({
    ...paging,
    status: z.enum(['SCHEDULED', 'ACTIVE', 'ENDED', 'CANCELLED']).optional(),
    from: instant.optional(),
    to: instant.optional(),
    sortBy: z.enum(['startsAt', 'endsAt', 'createdAt']).default('startsAt'),
    sortOrder,
  })
  .refine((v) => !v.from || !v.to || v.from <= v.to);
export type SaleQuery = z.output<typeof publicList> | z.output<typeof adminList>;
