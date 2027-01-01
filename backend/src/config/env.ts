import { z } from 'zod';

const origin = z.url({ protocol: /^https?$/ }).refine((value) => {
  return URL.parse(value)?.origin === value;
}, 'Use an exact http(s) origin without a path or trailing slash');

const positiveInteger = (max: number) =>
  z
    .string()
    .regex(/^[1-9]\d*$/)
    .transform(Number)
    .pipe(z.int().max(max));

const schema = z.object({
  JWT_ACCESS_SECRET: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .refine(
      (value) =>
        Buffer.from(value, 'base64url').toString('base64url') === value &&
        new Set(value).size >= 16,
      'Use a randomly generated 32-byte base64url key',
    ),
  JWT_ACCESS_EXPIRES_IN: positiveInteger(900),
  JWT_ISSUER: z.string().trim().min(1).max(128),
  JWT_AUDIENCE: z.string().trim().min(1).max(128),
  REFRESH_TOKEN_EXPIRES_IN: positiveInteger(604800),
  REFRESH_COOKIE_NAME: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/),
  AUTH_REGISTER_LIMIT: positiveInteger(10000),
  AUTH_LOGIN_LIMIT: positiveInteger(10000),
  AUTH_REFRESH_LIMIT: positiveInteger(10000),
  NODE_ENV: z.enum(['development', 'test', 'production']),
  PORT: z
    .string()
    .regex(/^\d+$/, 'Expected a numeric TCP port')
    .transform(Number)
    .pipe(z.int().min(1).max(65535)),
  API_VERSION: z.string().regex(/^v[1-9]\d*$/, 'Expected a version such as v1'),
  MONGODB_URI: z.url({ protocol: /^mongodb(\+srv)?$/ }).refine((value) => {
    const url = URL.parse(value);
    return Boolean(url?.hostname && /^\/[^/]+$/.test(url.pathname));
  }, 'Include a host and database name'),
  REDIS_URL: z.url({ protocol: /^rediss?$/ }).refine((value) => {
    const url = URL.parse(value);
    return Boolean(url?.hostname && /^\/?\d*$/.test(url.pathname));
  }, 'Include a Redis host and optional numeric database'),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']),
  CORS_ORIGINS: z
    .string()
    .transform((value) => (value.trim() ? value.split(',').map((item) => item.trim()) : []))
    .pipe(z.array(origin)),
});

export type Config = z.infer<typeof schema>;

export class ConfigurationError extends Error {}

export function parseConfig(source: NodeJS.ProcessEnv): Config {
  const result = schema.safeParse(source);
  if (!result.success) {
    const issues = result.error.issues.map(({ path, message }) => `${path.join('.')}: ${message}`);
    throw new ConfigurationError(issues.join('; '));
  }
  return result.data;
}
