import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { Types, type Connection } from 'mongoose';
import { connectDatabase } from '../../src/infrastructure/database/mongodb';
import { createLogger } from '../../src/infrastructure/logger/logger';
import { createAuth, type Auth } from '../../src/modules/auth/auth.service';
import { createSessions, resetAdminPassword } from '../../src/modules/auth/session.service';
import { createUsers, type Users } from '../../src/modules/users/user.service';
import { createProducts } from '../../src/modules/products/product.service';
import { newProduct } from '../../src/modules/products/product.validation';
import { config, testEnv } from '../helpers/config';

jest.setTimeout(30000);
const database = 'quickkart_test_' + randomUUID().replaceAll('-', '');
const uri = config.MONGODB_URI.replace('/quickkart_test?', '/' + database + '?');
const logger = createLogger(config, { write: () => {} });
let db: Connection;
let auth: Auth;
let users: Users;
const secret = () => randomBytes(24).toString('base64url');

async function account(role: 'CUSTOMER' | 'ADMIN') {
  const input = { email: randomUUID() + '@example.test', password: secret() };
  const user = await users.create({ ...input, name: 'Test account' }, role);
  return { input, user, userId: new Types.ObjectId(user.id) };
}

beforeAll(async () => {
  db = await connectDatabase(uri, logger);
  if (db.name !== database) throw new Error('Refusing non-test database');
  auth = await createAuth(config, db);
  users = await createUsers(db);
});

afterAll(async () => {
  try {
    if (db?.name === database && /^quickkart_test_[0-9a-f]{32}$/.test(database))
      await db.dropDatabase();
  } finally {
    await db?.destroy();
  }
});

test('reset preserves identities and catalog records and invalidates only the target admin sessions', async () => {
  const { input, user, userId } = await account('ADMIN');
  const other = await account('ADMIN');
  const buyer = await account('CUSTOMER');
  const independent = await auth.login(other.input);
  const customer = await auth.login(buyer.input);
  const products = await createProducts(db);
  const item = await products.create(
    newProduct.parse({ sku: 'RESET-1', name: 'Keyboard', priceMinor: 10000 }),
    user.id,
  );
  const catalog = await db.collection('products').findOne({ sku: item.sku });
  const previous = await auth.login(input);
  await auth.logout(previous.refreshToken);
  const legacy = await auth.login(input);
  const families = db.collection('refreshSessions');
  await families.updateOne({ userId, revokedAt: null }, { $unset: { passwordChangedAt: '' } });
  const current = await auth.refresh((await auth.login(input)).refreshToken);
  const tokens = db.collection('refreshTokens');
  const tokenCount = await tokens.countDocuments();
  const accounts = db.collection('users');
  const before = await accounts.findOne({ _id: userId });
  const userCount = await accounts.countDocuments();
  const password = '  ' + secret() + '🔑  ';
  await resetAdminPassword(db, { email: ' ' + input.email.toUpperCase() + ' ', password });
  const changed = await accounts.findOne({ _id: userId });
  expect(changed).toMatchObject({
    _id: userId,
    name: user.name,
    email: user.email,
    role: 'ADMIN',
    status: 'ACTIVE',
  });
  expect(changed?.createdAt).toEqual(before?.createdAt);
  expect(changed?.passwordHash).toMatch(/^\$argon2id\$/);
  expect(changed?.passwordHash).not.toEqual(before?.passwordHash);
  expect(changed?.passwordChangedAt).not.toEqual(before?.passwordChangedAt);
  expect(await accounts.countDocuments()).toBe(userCount);
  expect(await db.collection('products').findOne({ sku: item.sku })).toEqual(catalog);
  expect(await tokens.countDocuments()).toBe(tokenCount);
  expect(await families.countDocuments({ userId, revocationReason: 'PASSWORD_RESET' })).toBe(2);
  expect(await families.countDocuments({ userId, revocationReason: 'LOGOUT' })).toBe(1);
  for (const grant of [legacy, current]) {
    await expect(auth.authenticate(grant.data.accessToken)).rejects.toMatchObject({
      code: 'SESSION_REVOKED',
    });
    await expect(auth.refresh(grant.refreshToken)).rejects.toMatchObject({
      code: 'SESSION_REVOKED',
    });
  }
  await expect(auth.login(input)).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
  const fresh = await auth.login({ email: input.email, password });
  expect(fresh.data.user).toEqual(user);
  await expect(auth.authenticate(fresh.data.accessToken)).resolves.toMatchObject({ user });
  await expect(auth.authenticate(independent.data.accessToken)).resolves.toMatchObject({
    user: other.user,
  });
  await expect(auth.refresh(customer.refreshToken)).resolves.toMatchObject({
    data: { user: buyer.user },
  });
});

test('reset cannot provision, promote a customer or replace a password with invalid input', async () => {
  const buyer = await account('CUSTOMER');
  const admin = await account('ADMIN');
  const grant = await auth.login(buyer.input);
  const before = await db.collection('users').find().toArray();
  for (const email of [buyer.input.email, randomUUID() + '@example.test']) {
    await expect(resetAdminPassword(db, { email, password: secret() })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  }
  await expect(
    resetAdminPassword(db, { email: admin.input.email, password: 'short' }),
  ).rejects.toMatchObject({ name: 'ZodError' });
  expect(await db.collection('users').find().toArray()).toEqual(before);
  await expect(auth.authenticate(grant.data.accessToken)).resolves.toMatchObject({
    user: buyer.user,
  });
});

test('failure during session revocation rolls back the password and every session change', async () => {
  const { input, userId } = await account('ADMIN');
  const first = await auth.login(input);
  const second = await auth.login(input);
  const families = db.collection('refreshSessions');
  // Only the fixture's second PASSWORD_RESET write violates this unique constraint.
  const index = await families.createIndex(
    { revocationReason: 1 },
    {
      unique: true,
      partialFilterExpression: { userId, revocationReason: 'PASSWORD_RESET' },
    },
  );
  try {
    const before = await db.collection('users').findOne({ _id: userId });
    await expect(
      resetAdminPassword(db, { email: input.email, password: secret() }),
    ).rejects.toMatchObject({ code: 11000 });
    expect(await db.collection('users').findOne({ _id: userId })).toEqual(before);
    expect(await families.countDocuments({ userId, revokedAt: null })).toBe(2);
    await auth.authenticate(first.data.accessToken);
    await auth.refresh(second.refreshToken);
    await auth.login(input);
  } finally {
    await families.dropIndex(index);
  }
});

test('a login verified before reset cannot open a usable session afterward', async () => {
  const { input, user } = await account('ADMIN');
  const sessions = await createSessions(db, users, config.REFRESH_TOKEN_EXPIRES_IN);
  const verified = await users.verify(input.email, input.password);
  await resetAdminPassword(db, { email: input.email, password: secret() });
  const stale = await sessions.open(user.id, verified.passwordChangedAt);
  await expect(sessions.authenticate(user.id, stale.sessionId)).rejects.toMatchObject({
    status: 401,
  });
  await expect(sessions.rotate(stale.refreshToken)).rejects.toMatchObject({ status: 401 });
});

test('the CLI rejects pipes and ignores provisioning environment credentials', async () => {
  const { input } = await account('ADMIN');
  const password = secret();
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'src/scripts/reset-admin-password.ts'],
    {
      encoding: 'utf8',
      timeout: 15000,
      input: [input.email, password, password].join('\n'),
      env: {
        ...process.env,
        ...testEnv,
        MONGODB_URI: uri,
        ADMIN_EMAIL: input.email,
        ADMIN_PASSWORD: password,
      },
    },
  );
  expect(result.status).toBe(1);
  const output = result.stdout + result.stderr;
  expect(output).toContain('interactive terminal');
  expect(output).not.toContain(input.email);
  expect(output).not.toContain(password);
  await auth.login(input);
});
