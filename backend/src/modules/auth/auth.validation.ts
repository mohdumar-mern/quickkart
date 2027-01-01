import { z } from 'zod';

const password = z.string().refine((value) => {
  const length = Array.from(value).length;
  return length >= 12 && length <= 128 && value.isWellFormed();
}, 'Use 12 to 128 Unicode characters');

export const credentials = z.strictObject({
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  password,
});

export const registration = credentials.extend({
  name: z.string().trim().min(1).max(100),
});

export const refreshCookie = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
