import { randomBytes, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { mongo } from 'mongoose';
import request from 'supertest';
import { createApp } from '../../src/app';
import { parseConfig } from '../../src/config/env';
import { createLogger } from '../../src/infrastructure/logger/logger';
import { credentials } from '../../src/modules/auth/auth.validation';
import { accessTokens, newRefreshToken, digest } from '../../src/modules/auth/token.service';
import { config, testEnv } from '../helpers/config';

const access = accessTokens(config);
const now = Math.floor(Date.now() / 1000);
const id = '1234567890abcdef12345678';
const claims = {
  sub: id,
  sid: id,
  iat: now,
  exp: now + 600,
  iss: config.JWT_ISSUER,
  aud: config.JWT_AUDIENCE,
  jti: randomUUID(),
  purpose: 'access',
};
const key = Buffer.from(config.JWT_ACCESS_SECRET, 'base64url');

test.each([undefined, '', 'placeholder', 'A'.repeat(43)])(
  'production rejects missing or weak signing material %#',
  (secret) => {
    expect(() =>
      parseConfig({ ...testEnv, NODE_ENV: 'production', JWT_ACCESS_SECRET: secret }),
    ).toThrow('JWT_ACCESS_SECRET');
  },
);

test.each([
  { exp: now - 1 },
  { exp: undefined },
  { exp: now + 1000 },
  { iss: 'wrong' },
  { aud: 'wrong' },
  { sub: 'bad' },
  { sid: 42 },
  { sid: undefined },
  { purpose: 'refresh' },
  { iat: now + 60 },
])('rejects a signed JWT with invalid claims %#', (overrides) => {
  const payload = Object.fromEntries(
    Object.entries({ ...claims, ...overrides }).filter(([, v]) => v !== undefined),
  );
  const token = jwt.sign(payload, key, { algorithm: 'HS256' });
  expect(() => access.verify(token)).toThrow('Valid credentials');
});

test('rejects wrong signature, missing iat and unexpected algorithm', () => {
  for (const token of [
    jwt.sign(claims, randomBytes(32)),
    jwt.sign(claims, key, { algorithm: 'HS512' }),
    jwt.sign(claims, key, { noTimestamp: true }),
  ])
    expect(() => access.verify(token)).toThrow();
});

test('JWT is bound to the family and cannot outlive it', () => {
  const deadline = new Date(Date.now() + 40000);
  const grant = access.issue(id, id, deadline);
  expect(grant.expiresIn).toBeLessThanOrEqual(40);
  expect(access.verify(grant.accessToken)).toEqual({ userId: id, sessionId: id });
  expect(jwt.decode(grant.accessToken)).not.toHaveProperty('role');
  expect(() => access.issue(id, id, new Date(0))).toThrow();
});

test('opaque tokens are independent and yield stable lookup digests', () => {
  const raw = newRefreshToken();
  expect(raw).toHaveLength(43);
  expect(raw).not.toEqual(newRefreshToken());
  expect(digest(raw)).toMatch(/^[a-f0-9]{64}$/);
  expect(digest(raw)).toEqual(digest(raw));
});

test('long Unicode passphrases preserve whitespace and exact characters', () => {
  const password = ' ' + '🎨'.repeat(126) + ' ';
  expect(credentials.parse({ email: 'user@example.test', password }).password).toBe(password);
  expect(
    credentials.safeParse({ email: 'user@example.test', password: password + 'x' }).success,
  ).toBe(false);
});

test('a driver error returns a sanitized 503 and auth credentials are redacted', async () => {
  const logs: string[] = [];
  const logger = createLogger(config, {
    write: (line) => {
      logs.push(line);
    },
  });
  const hidden = randomUUID();
  logger.info({
    JWT_ACCESS_SECRET: hidden,
    ADMIN_PASSWORD: hidden,
    user: { passwordHash: hidden },
    token: { digest: hidden },
  });
  const app = createApp(config, logger, {
    mongodb: () => Promise.resolve(true),
    redis: () => Promise.resolve(true),
    isStopping: () => {
      throw new mongo.MongoNetworkError(hidden);
    },
  });
  const result = await request(app).get('/health/ready').expect(503);
  expect(result.body).toMatchObject({ error: { code: 'UNAVAILABLE' } });
  expect(result.text + logs.join('')).not.toContain(hidden);
});
