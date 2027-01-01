import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { Router } from 'express';
import { Types, type Connection } from 'mongoose';
import request from 'supertest';
import { z } from 'zod';
import { createApp } from '../../src/app';
import { authenticate, authorize } from '../../src/common/middleware/authenticate';
import { connectDatabase } from '../../src/infrastructure/database/mongodb';
import { createLogger } from '../../src/infrastructure/logger/logger';
import { createRedisClient } from '../../src/infrastructure/redis/client';
import { authRoutes } from '../../src/modules/auth/auth.routes';
import { createAuth, type Auth } from '../../src/modules/auth/auth.service';
import { digest } from '../../src/modules/auth/token.service';
import { userModel } from '../../src/modules/users/user.model';
import { config, testEnv } from '../helpers/config';

jest.setTimeout(30000);
const database = `quickkart_test_${randomUUID().replaceAll('-', '')}`;
const uri = config.MONGODB_URI.replace('/quickkart_test?', `/${database}?`);
const logs: string[] = [];
const logger = createLogger(config, {
  write: (line) => {
    logs.push(line);
  },
});
const redis = createRedisClient(config.REDIS_URL, logger);
let db: Connection;
let auth: Auth;
let app: ReturnType<typeof createApp>;
const root = '/api/v1/auth';
const origin = 'http://localhost:5173';
const password = `  ${randomBytes(20).toString('hex')}  `;
const customer = () => ({ name: 'Test Buyer', email: `${randomUUID()}@example.test`, password });
const ready = () => Promise.resolve(true);

function application(options = config, client = redis, namespace = database) {
  const router = Router();
  router.use(authRoutes(options, auth, client.client, namespace));
  router.get('/only-admin', authenticate(auth), authorize('ADMIN'), (_req, res) => {
    res.sendStatus(204);
  });
  router.get('/either', authenticate(auth), authorize('CUSTOMER', 'ADMIN'), (_req, res) => {
    res.sendStatus(204);
  });
  router.get('/no-auth', authorize('ADMIN'), (_req, res) => {
    res.sendStatus(204);
  });
  return createApp(
    options,
    logger,
    { mongodb: ready, redis: ready, isStopping: () => false },
    router,
  );
}

beforeAll(async () => {
  db = await connectDatabase(uri, logger);
  if (db.name !== database) throw new Error('Refusing non-test database');
  auth = await createAuth(config, db);
  await redis.connect();
  app = application();
});

afterAll(async () => {
  try {
    if (db?.name === database && db.db && /^quickkart_test_[a-f0-9]{32}$/.test(database)) {
      for (const collection of ['refreshTokens', 'refreshSessions', 'users']) {
        await db.db.collection(collection).drop();
      }
    }
  } finally {
    await Promise.all([redis.close(), db?.destroy()]);
  }
});

const post = (route: string, server = app) =>
  request(server)
    .post(root + route)
    .set('Origin', origin);
const me = (access: string) =>
  request(app)
    .get(root + '/me')
    .auth(access, { type: 'bearer' });
const refresh = (cookie: string) => post('/refresh').set('Cookie', cookie);

function grant(result: request.Response) {
  const data = z
    .strictObject({
      user: z.strictObject({
        id: z.string(),
        name: z.string(),
        email: z.string(),
        role: z.enum(['CUSTOMER', 'ADMIN']),
      }),
      accessToken: z.string(),
      expiresIn: z.number().positive().max(900),
    })
    .parse(z.object({ data: z.unknown() }).parse(result.body).data);
  const header = z.array(z.string()).parse(result.headers['set-cookie'])[0];
  if (!header) throw new Error('Missing cookie');
  const cookie = header.split(';')[0] ?? '';
  expect(cookie).toMatch(/^refresh=[\w-]{43}$/);
  return { ...data, header, cookie };
}

async function register(input = customer()) {
  await post('/register').send(input).expect(201);
  return input;
}

async function login(input: ReturnType<typeof customer>, server = app) {
  return grant(
    await post('/login', server).send({ email: input.email, password: input.password }).expect(200),
  );
}

test('required unique, lookup and absolute TTL indexes exist on MongoDB', async () => {
  const indexes = async (name: string) => db.collection(name).indexes();
  expect(await indexes('users')).toContainEqual(
    expect.objectContaining({ key: { email: 1 }, unique: true }),
  );
  expect(await indexes('refreshSessions')).toContainEqual(
    expect.objectContaining({ key: { userId: 1, revokedAt: 1 } }),
  );
  expect(await indexes('refreshTokens')).toContainEqual(
    expect.objectContaining({ key: { digest: 1 }, unique: true }),
  );
  expect(await indexes('refreshTokens')).toContainEqual(
    expect.objectContaining({ key: { familyId: 1, createdAt: 1 } }),
  );
  for (const name of ['refreshSessions', 'refreshTokens']) {
    expect(await indexes(name)).toContainEqual(
      expect.objectContaining({ key: { expiresAt: 1 }, expireAfterSeconds: 0 }),
    );
  }
});

test('registration normalizes identity, stores Argon2id and never serializes the hash', async () => {
  const input = customer();
  const result = await post('/register')
    .send({ ...input, email: `  ${input.email.toUpperCase()}  ` })
    .expect(201);
  const profile = z.strictObject({
    name: z.string(),
    id: z.string(),
    email: z.string(),
    role: z.literal('CUSTOMER'),
  });
  expect(z.object({ data: profile }).parse(result.body).data.email).toBe(input.email);
  const User = userModel(db);
  const stored = await User.findOne({ email: input.email }).select('+passwordHash').orFail();
  expect(stored.passwordHash).toMatch(/^\$argon2id\$/);
  expect(JSON.stringify(stored)).not.toContain('passwordHash');
  expect((await User.findById(stored._id).orFail()).passwordHash).toBeUndefined();
  expect(result.text + logs.join('')).not.toContain(input.password);
  await post('/register').send(input).expect(409);
});

test('concurrent registrations with equivalent emails have one winner', async () => {
  const input = customer();
  const responses = await Promise.all(
    [input.email, input.email.toUpperCase(), ` ${input.email} `].map((email) =>
      post('/register').send({ ...input, email }),
    ),
  );
  expect(responses.map((r) => r.status).sort()).toEqual([201, 409, 409]);
  expect(await userModel(db).countDocuments({ email: input.email })).toBe(1);
});

test('operator CLI refuses an existing customer and does not expose credentials', async () => {
  const input = await register();
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/scripts/create-admin.ts'], {
    env: {
      ...process.env,
      ...testEnv,
      MONGODB_URI: uri,
      ADMIN_NAME: input.name,
      ADMIN_EMAIL: input.email,
      ADMIN_PASSWORD: input.password,
    },
    encoding: 'utf8',
    timeout: 15000,
  });
  expect(result.status).toBe(1);
  expect(result.stdout).toContain('Account already exists');
  expect(result.stdout + result.stderr).not.toContain(input.password);
  expect((await userModel(db).findOne({ email: input.email }).orFail()).role).toBe('CUSTOMER');
});

test('a failed replacement insert rolls back consumption and leaves the old cookie usable', async () => {
  const first = await login(await register());
  const family = await db
    .collection('refreshSessions')
    .findOne({ userId: new Types.ObjectId(first.user.id) });
  if (!family) throw new Error('Missing test family');
  const tokens = db.collection('refreshTokens');
  // Reject the second record only for this disposable family.
  const index = await tokens.createIndex(
    { familyId: 1 },
    { unique: true, partialFilterExpression: { familyId: family._id } },
  );
  try {
    const response = await refresh(first.cookie).expect(503);
    expect(response.body).toMatchObject({ error: { code: 'UNAVAILABLE' } });
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(response.text).not.toContain('E11000');
    expect(await tokens.countDocuments({ familyId: family._id, rotatedAt: null })).toBe(1);
  } finally {
    await tokens.dropIndex(index);
  }
  await refresh(first.cookie).expect(200);
});

test.each([
  { email: 'invalid' },
  { password: 'short' },
  { password: 'x'.repeat(129) },
  { name: '' },
  { name: undefined },
  { email: undefined },
  { password: undefined },
  { role: 'ADMIN' },
  { status: 'ACTIVE' },
  { passwordHash: 'no' },
])('registration rejects invalid input or extra fields %#', async (change) => {
  await post('/register')
    .send({ ...customer(), ...change })
    .expect(400);
});

test('invalid credentials, unknown account and disabled account are indistinguishable', async () => {
  const input = await register();
  await post('/login').send({ email: input.email }).expect(400);
  const wrong = await post('/login')
    .send({ email: input.email, password: password.trim() })
    .expect(401);
  const missing = await post('/login').send({ email: customer().email, password }).expect(401);
  await userModel(db).updateOne({ email: input.email }, { status: 'DISABLED' });
  const disabled = await post('/login').send({ email: input.email, password }).expect(401);
  for (const response of [wrong, missing, disabled]) {
    expect(response.body).toMatchObject({
      error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password.' },
    });
    expect(response.headers['set-cookie']).toBeUndefined();
  }
});

test('login, profile, host-only cookie, expiry and log secrecy', async () => {
  const input = await register();
  const session = await login(input);
  expect(session.header).toContain('HttpOnly');
  expect(session.header).toContain('SameSite=Strict');
  expect(session.header).toContain('Path=/api/v1/auth');
  expect(session.header).toContain('Expires=');
  expect(session.header).not.toMatch(/Domain=|Secure/);
  const profile = await me(session.accessToken).expect(200);
  expect(profile.body).toEqual({ data: session.user, requestId: profile.get('X-Request-Id') });
  const output = logs.join('');
  for (const secret of [session.cookie.slice(8), session.accessToken, input.email, input.password])
    expect(output).not.toContain(secret);
});

test('production cookie and clearing have matching Secure, path and SameSite attributes', async () => {
  const production = application({ ...config, NODE_ENV: 'production' });
  const session = await login(await register(), production);
  const response = await post('/logout', production).set('Cookie', session.cookie).expect(200);
  for (const header of [session.header, String(response.headers['set-cookie'])]) {
    for (const attr of ['Secure', 'HttpOnly', 'SameSite=Strict', 'Path=/api/v1/auth'])
      expect(header).toContain(attr);
  }
  expect(String(response.headers['set-cookie'])).toContain('1970');
});

test.each(['', 'Basic invalid', 'Bearer malformed', 'Bearer a.b.c', 'Bearer two words'])(
  'rejects invalid Authorization header %#',
  async (value) => {
    await request(app)
      .get(root + '/me')
      .set('Authorization', value)
      .expect(401);
  },
);

test('DB role and status updates apply to the next bearer request and refresh', async () => {
  const input = await register();
  const session = await login(input);
  const call = (path: string) =>
    request(app)
      .get(root + path)
      .auth(session.accessToken, { type: 'bearer' });
  await request(app)
    .get(root + '/only-admin')
    .expect(401);
  await call('/no-auth').expect(401);
  await call('/only-admin').expect(403);
  await call('/either').expect(204);
  const User = userModel(db);
  await User.updateOne({ email: input.email }, { role: 'ADMIN' });
  await call('/only-admin').expect(204);
  await call('/either').expect(204);
  await User.updateOne({ email: input.email }, { role: 'CUSTOMER' });
  await call('/only-admin').expect(403);
  await User.updateOne({ email: input.email }, { status: 'DISABLED' });
  await me(session.accessToken).expect(401);
  await refresh(session.cookie).expect(401);
});

test('refresh rotates once, stores only digests and preserves the original deadline', async () => {
  const first = await login(await register());
  const next = grant(await refresh(first.cookie).expect(200));
  expect(next.cookie).not.toBe(first.cookie);
  expect(next.accessToken).not.toBe(first.accessToken);
  const family = await db
    .collection('refreshSessions')
    .findOne({ userId: new Types.ObjectId(first.user.id) });
  const history = await db.collection('refreshTokens').find({ familyId: family?._id }).toArray();
  expect(history).toHaveLength(2);
  for (const current of [first, next]) {
    const raw = current.cookie.slice(8);
    expect(JSON.stringify([history, family])).not.toContain(raw);
    expect(history.find((row) => row.digest === digest(raw))?.expiresAt).toEqual(family?.expiresAt);
  }
  const prior = history.find((row) => row.digest === digest(first.cookie.slice(8)));
  expect(prior?.rotatedAt).toBeTruthy();
  expect(prior?.replacedBy).toEqual(family?.currentTokenId);
  await me(next.accessToken).expect(200);
});

test('even an older consumed token commits REUSE revocation before returning 401', async () => {
  const input = await register();
  const first = await login(input);
  const independent = await login(input);
  const second = grant(await refresh(first.cookie).expect(200));
  const third = grant(await refresh(second.cookie).expect(200));
  const replay = await refresh(first.cookie).expect(401);
  expect(replay.body).toMatchObject({ error: { code: 'SESSION_REVOKED' } });
  const family = await db
    .collection('refreshSessions')
    .findOne({ userId: new Types.ObjectId(first.user.id), revocationReason: 'REUSE' });
  expect(family?.revokedAt).toBeTruthy();
  await refresh(third.cookie).expect(401);
  await me(first.accessToken).expect(401);
  await me(third.accessToken).expect(401);
  await me(independent.accessToken).expect(200);
});

test('two racing refreshes produce one successor and durable family revocation', async () => {
  const first = await login(await register());
  const responses = await Promise.all([refresh(first.cookie), refresh(first.cookie)]);
  expect(responses.map((r) => r.status).sort()).toEqual([200, 401]);
  const winner = responses.find((r) => r.status === 200);
  if (!winner) throw new Error('Expected one rotation');
  const next = grant(winner);
  const family = await db
    .collection('refreshSessions')
    .findOne({ userId: new Types.ObjectId(first.user.id) });
  expect(family?.revocationReason).toBe('REUSE');
  expect(await db.collection('refreshTokens').countDocuments({ familyId: family?._id })).toBe(2);
  await me(next.accessToken).expect(401);
  await refresh(next.cookie).expect(401);
});

test('missing, malformed, unknown or expired refresh credentials fail without waiting for TTL', async () => {
  await post('/refresh').expect(401);
  await refresh('refresh=invalid').expect(401);
  await refresh(`refresh=${randomBytes(32).toString('base64url')}`).expect(401);
  const first = await login(await register());
  await db
    .collection('refreshSessions')
    .updateOne({ userId: new Types.ObjectId(first.user.id) }, { $set: { expiresAt: new Date(0) } });
  await refresh(first.cookie).expect(401);
  await me(first.accessToken).expect(401);
});

test('logout accepts only the cookie, clears it, revokes access and is idempotent', async () => {
  const first = await login(await register());
  for (let i = 0; i < 2; i++) {
    const result = await post('/logout')
      .set('Authorization', 'Bearer expired')
      .set('Cookie', first.cookie)
      .expect(200);
    expect(String(result.headers['set-cookie'])).toMatch(/refresh=;.*1970/);
  }
  await post('/logout').expect(200);
  await refresh(first.cookie).expect(401);
  await me(first.accessToken).expect(401);
});

test('logout-all is authenticated and isolated by account', async () => {
  const input = await register();
  const first = await login(input);
  const second = await login(input);
  const other = await login(await register());
  await post('/logout-all').expect(401);
  const result = await post('/logout-all').auth(first.accessToken, { type: 'bearer' }).expect(200);
  expect(String(result.headers['set-cookie'])).toContain('1970');
  for (const s of [first, second]) {
    await me(s.accessToken).expect(401);
    await refresh(s.cookie).expect(401);
  }
  await me(other.accessToken).expect(200);
});

test.each(['/login', '/register', '/refresh', '/logout', '/logout-all'])(
  'POST %s enforces trusted Origin independently of CORS',
  async (path) => {
    await request(app)
      .post(root + path)
      .expect(403);
    await request(app)
      .post(root + path)
      .set('Origin', 'https://example.test.evil.test')
      .expect(403);
  },
);

test('shared Redis limits span app instances and ignore spoofed forwarding headers', async () => {
  const options = { ...config, AUTH_LOGIN_LIMIT: 1, AUTH_REFRESH_LIMIT: 1, AUTH_REGISTER_LIMIT: 1 };
  const one = application(options, redis, database + '-limited');
  const two = application(options, redis, database + '-limited');
  for (const path of ['/register', '/login', '/refresh']) {
    await post(path, one)
      .set('X-Forwarded-For', '192.0.2.10')
      .expect(path === '/refresh' ? 401 : 400);
    const response = await post(path, two).set('X-Forwarded-For', '192.0.2.11').expect(429);
    expect(Number(response.get('Retry-After'))).toBeGreaterThan(0);
  }
});

test('disconnected Redis still enforces per-process login limits', async () => {
  const offline = createRedisClient(config.REDIS_URL, logger);
  const isolated = application({ ...config, AUTH_LOGIN_LIMIT: 1 }, offline);
  try {
    const input = await register();
    const session = await login(input, isolated);
    await me(session.accessToken).expect(200);
    await post('/login', isolated).expect(429);
  } finally {
    await offline.close();
  }
});
