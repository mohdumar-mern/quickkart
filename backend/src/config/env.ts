import { z } from 'zod';

const origin = z.url({ protocol: /^https?$/ }).refine((value) => {
  return URL.parse(value)?.origin === value;
}, 'Use an exact http(s) origin without a path or trailing slash');

const schema = z.object({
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
