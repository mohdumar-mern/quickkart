import request from 'supertest';
import { z } from 'zod';
import { createApp } from '../../src/app';
import { AppError } from '../../src/common/errors/app-error';
import { createLogger } from '../../src/infrastructure/logger/logger';
import { readiness, type HealthChecks } from '../../src/modules/health/health';
import { config } from '../helpers/config';

function setup(overrides: Partial<HealthChecks> = {}) {
  const logs: string[] = [];
  const logger = createLogger(config, {
    write: (line) => {
      logs.push(line);
    },
  });
  const checks = {
    mongodb: jest.fn().mockResolvedValue(true),
    redis: jest.fn().mockResolvedValue(true),
    isStopping: () => false,
    ...overrides,
  };
  return { app: createApp(config, logger, checks), checks, logs, logger };
}

test('liveness does not query dependencies and responses have distinct server request IDs', async () => {
  const { app, checks } = setup();
  const first = await request(app).get('/health').set('X-Request-Id', 'untrusted').expect(200);
  const second = await request(app).get('/api/v1/health').expect(200);
  expect(first.body).toMatchObject({
    data: { status: 'alive' },
    requestId: first.get('X-Request-Id'),
  });
  z.object({
    data: z.object({ timestamp: z.iso.datetime(), uptimeSeconds: z.number().nonnegative() }),
  }).parse(first.body);
  expect(first.get('X-Request-Id')).toMatch(/^[a-f\d-]{36}$/);
  expect(first.get('X-Request-Id')).not.toBe(second.get('X-Request-Id'));
  expect(checks.mongodb).not.toHaveBeenCalled();
  expect(checks.redis).not.toHaveBeenCalled();
});

test('readiness includes both measured probes', async () => {
  const { app } = setup();
  const response = await request(app).get('/api/v1/health/ready').expect(200);
  expect(response.body).toMatchObject({
    data: {
      status: 'ready',
      dependencies: {
        mongodb: { status: 'up' },
        redis: { status: 'up' },
      },
    },
  });
  const measured = z.object({ responseTimeMs: z.number().nonnegative() });
  z.object({
    data: z.object({ dependencies: z.object({ mongodb: measured, redis: measured }) }),
  }).parse(response.body);
});

test('MongoDB failure prevents readiness, Redis failure alone degrades it', async () => {
  const down = () => Promise.reject(new Error('secret'));
  const { app, logs } = setup({ mongodb: down });
  const response = await request(app).get('/health/ready').expect(503);
  expect(response.body).toMatchObject({
    error: { code: 'UNAVAILABLE', details: { dependencies: { mongodb: { status: 'down' } } } },
  });
  expect(response.text + logs.join('')).not.toContain('secret');
  const degraded = await request(setup({ redis: down }).app)
    .get('/health/ready')
    .expect(200);
  expect(degraded.body).toMatchObject({ data: { status: 'degraded' } });
});

test('draining stops readiness even before dependencies close', async () => {
  await request(setup({ isStopping: () => true }).app)
    .get('/health/ready')
    .expect(503);
});

test('hanging probes share a bounded parallel deadline', async () => {
  jest.useFakeTimers();
  try {
    const hang = () => new Promise<boolean>(() => undefined);
    const { checks, logger } = setup({ mongodb: hang, redis: hang });
    const result = readiness(checks, logger);
    await jest.advanceTimersByTimeAsync(1500);
    await expect(result).resolves.toMatchObject({ status: 'unavailable' });
  } finally {
    jest.useRealTimers();
  }
});

test('404, malformed and oversized JSON use consistent errors', async () => {
  const { app } = setup();
  const missing = await request(app).get('/api/v1/missing').expect(404);
  expect(missing.body).toMatchObject({
    error: { code: 'NOT_FOUND' },
    requestId: missing.get('X-Request-Id'),
  });
  const bad = await request(app).post('/unknown').type('json').send('{"broken":').expect(400);
  expect(bad.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
  await request(app)
    .post('/unknown')
    .send({ input: 'x'.repeat(65536) })
    .expect(413);
});

test('helmet and exact origin allowlist apply to health responses', async () => {
  const { app } = setup();
  await request(app)
    .get('/health')
    .set('Origin', 'https://example.test')
    .expect('Access-Control-Allow-Origin', 'https://example.test')
    .expect('X-Content-Type-Options', 'nosniff');
  const response = await request(app).get('/health').set('Origin', 'https://other.test');
  expect(response.get('Access-Control-Allow-Origin')).toBeUndefined();
});

test.each([
  [new AppError(409, 'CONFLICT', 'Already exists.'), 409, 'CONFLICT'],
  [new z.ZodError([]), 400, 'VALIDATION_ERROR'],
  [new Error('secret'), 500, 'INTERNAL_ERROR'],
])('maps thrown errors through the Express boundary %#', async (error, status, code) => {
  const { app, logs } = setup({
    isStopping: () => {
      throw error;
    },
  });
  const result = await request(app).get('/health/ready').expect(status);
  expect(result.body).toMatchObject({ error: { code }, requestId: result.get('X-Request-Id') });
  expect(result.text + logs.join('')).not.toMatch(/secret|stack/);
});

test('structured logs omit headers, query strings, bodies and credentials', async () => {
  const { app, logger, logs } = setup();
  logger.info(
    {
      accessToken: 'secret',
      refreshToken: 'secret',
      password: 'secret',
      config: { MONGODB_URI: 'secret', REDIS_URL: 'secret' },
    },
    'redaction check',
  );
  const result = await request(app)
    .post('/missing?key=secret')
    .set('Authorization', 'Bearer secret')
    .set('Cookie', 'refresh=secret')
    .send({ password: 'secret' })
    .expect(404);
  const output = logs.join('');
  expect(output).not.toContain('secret');
  expect(output).toContain(result.get('X-Request-Id'));
  expect(output).toContain('"method":"POST"');
  expect(output).toContain('"path":"/missing"');
  expect(output).toContain('"status":404');
  expect(output).toContain('responseTime');
});
