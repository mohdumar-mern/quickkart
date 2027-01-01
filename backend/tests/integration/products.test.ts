import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { mongo, Types, type Connection } from 'mongoose';
import request from 'supertest';
import { z } from 'zod';
import { createApp } from '../../src/app';
import { connectDatabase } from '../../src/infrastructure/database/mongodb';
import { createLogger } from '../../src/infrastructure/logger/logger';
import { createAuth, type Auth } from '../../src/modules/auth/auth.service';
import { productRoutes } from '../../src/modules/products/product.routes';
import { createProducts, type Products } from '../../src/modules/products/product.service';
import { createUsers } from '../../src/modules/users/user.service';
import { config, testEnv } from '../helpers/config';

jest.setTimeout(30000);
const database = 'quickkart_test_' + randomUUID().replaceAll('-', '');
const uri = config.MONGODB_URI.replace('/quickkart_test?', '/' + database + '?');
const logger = createLogger(config, { write: () => {} });
const root = '/api/v1/products';
const admin = '/api/v1/admin/products';
const password = randomBytes(24).toString('hex');
const account = (name: string) => ({ name, email: name + '@example.test', password });
const input = {
  name: ' Apple iPhone 16 ',
  sku: ' apple-ip16 ',
  priceMinor: 6999900,
  images: ['https://example.com/iphone.webp'],
  category: ' Smartphones ',
  brand: 'Apple',
  description: '128GB model',
};
const publicFields = {
  id: z.string().regex(/^[a-f0-9]{24}$/),
  sku: z.string(),
  slug: z.string(),
  name: z.string(),
  priceMinor: z.number(),
  currency: z.literal('INR'),
  images: z.array(z.string()),
  description: z.string().nullable(),
  category: z.string().nullable(),
  brand: z.string().nullable(),
};
const publicSchema = z.strictObject({ ...publicFields, available: z.boolean().nullable() });
const adminSchema = z.strictObject({
  ...publicFields,
  status: z.enum(['ACTIVE', 'ARCHIVED']),
  createdBy: z.string(),
  updatedBy: z.string(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  archivedAt: z.iso.datetime().nullable(),
});
const one = (result: request.Response) => z.object({ data: adminSchema }).parse(result.body).data;
const page = z.object({
  data: z.array(publicSchema),
  meta: z.strictObject({ page: z.number(), limit: z.number(), hasNext: z.boolean() }),
});

let db: Connection;
let auth: Auth;
let products: Products;
let app: ReturnType<typeof createApp>;
let token: string;
let otherToken: string;
let customer: string;
let adminId: string;
let otherId: string;

const ready = () => Promise.resolve(true);
const authorized = (test: request.Test, access = token) => test.auth(access, { type: 'bearer' });
const create = async (body: object = input) =>
  one(await authorized(request(app).post(admin)).send(body).expect(201));
const list = async (query: Record<string, string | number | undefined> = {}) =>
  page.parse((await request(app).get(root).query(query).expect(200)).body);
const archive = (id: string, access = token) =>
  authorized(request(app).delete(admin + '/' + id), access);
const restore = (id: string, access = token) =>
  authorized(request(app).patch(admin + '/' + id + '/restore'), access);
const edit = (id: string, body: object, access = token) =>
  authorized(request(app).patch(admin + '/' + id), access).send(body);

beforeAll(async () => {
  db = await connectDatabase(uri, logger);
  if (db.name !== database || !/^quickkart_test_[a-f0-9]{32}$/.test(database))
    throw new Error('Refusing non-test database');
  auth = await createAuth(config, db);
  products = await createProducts(db);
  app = createApp(
    config,
    logger,
    { mongodb: ready, redis: ready, isStopping: () => false },
    undefined,
    productRoutes(auth, products),
  );
  const users = await createUsers(db);
  for (const name of ['operator', 'other', 'customer', 'disabled']) {
    await users.create(account(name), name === 'customer' ? 'CUSTOMER' : 'ADMIN');
  }
  const grant = async (name: string) =>
    (await auth.login({ email: account(name).email, password })).data;
  const first = await grant('operator');
  const second = await grant('other');
  adminId = first.user.id;
  otherId = second.user.id;
  token = first.accessToken;
  otherToken = second.accessToken;
  customer = (await grant('customer')).accessToken;
});
beforeEach(async () => {
  if (db.name !== database) throw new Error('Refusing non-test database');
  await db.collection('inventory').deleteMany({});
  await db.collection('products').deleteMany({});
});
afterAll(async () => {
  try {
    if (db?.name === database && /^quickkart_test_[a-f0-9]{32}$/.test(database))
      await db.dropDatabase();
  } finally {
    await db?.destroy();
  }
});

test('catalog indexes are initialized before traffic and MongoDB enforces uniqueness and lifecycle invariants', async () => {
  const collection = db.collection('products');
  const indexes = await collection.indexes();
  for (const field of ['sku', 'slug'])
    expect(indexes).toContainEqual(expect.objectContaining({ key: { [field]: 1 }, unique: true }));
  for (const field of ['nameKey', 'priceMinor', 'createdAt'])
    expect(indexes).toContainEqual(
      expect.objectContaining({ key: { status: 1, [field]: 1, _id: 1 } }),
    );
  const item = await create();
  const stored = await collection.findOne({ sku: item.sku });
  expect(stored).toMatchObject({
    revision: 0,
    createdBy: new Types.ObjectId(adminId),
    nameKey: 'apple iphone 16',
  });
  expect(stored).not.toHaveProperty('stock');
  expect(stored).not.toHaveProperty('__v');
  await expect(
    collection.insertOne({ ...stored, _id: new Types.ObjectId(), sku: 'OTHER' }),
  ).rejects.toMatchObject({ code: 11000 });
  for (const change of [
    { priceMinor: 1.5 },
    { priceMinor: 0 },
    { revision: -1 },
    { status: 'ARCHIVED' },
    { archivedAt: new Date() },
  ]) {
    await expect(collection.updateOne({ sku: item.sku }, { $set: change })).rejects.toMatchObject({
      code: 121,
    });
  }
});

test('admin creates, customer and visitor read safe DTOs, edit preserves identity and refreshes search keys', async () => {
  const product = await create();
  expect(product).toMatchObject({
    sku: 'APPLE-IP16',
    name: 'Apple iPhone 16',
    priceMinor: 6999900,
    images: input.images,
    slug: 'apple-iphone-16-' + product.id,
    category: 'Smartphones',
    createdBy: adminId,
    updatedBy: adminId,
    status: 'ACTIVE',
    archivedAt: null,
  });
  const detail = root + '/' + product.id;
  for (const test of [request(app).get(detail), authorized(request(app).get(detail), customer)]) {
    const result = await test.expect(200);
    expect(z.object({ data: publicSchema }).parse(result.body).data).toEqual(
      (await list()).data[0],
    );
    expect(result.body).toMatchObject({ requestId: result.headers['x-request-id'] });
  }
  const updated = one(
    await edit(
      product.id,
      { name: ' New model ', category: null, images: [], priceMinor: 1 },
      otherToken,
    ).expect(200),
  );
  expect(updated).toMatchObject({
    name: 'New model',
    category: null,
    images: [],
    priceMinor: 1,
    brand: 'Apple',
    createdBy: adminId,
    createdAt: product.createdAt,
    updatedBy: otherId,
    sku: product.sku,
    slug: product.slug,
  });
  expect((await list({ search: 'iphone' })).data).toEqual([]);
  expect((await list({ q: 'new' })).data[0]?.id).toEqual(product.id);
  expect((await create({ ...input, sku: 'OTHER' })).slug).not.toBe(product.slug);
});

test('concurrent normalized SKU creation has one winner and archived products retain the key', async () => {
  const results = await Promise.all(
    ['abc', ' ABC ', 'AbC', 'abc'].map((sku) =>
      authorized(request(app).post(admin)).send({ ...input, sku }),
    ),
  );
  expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
  for (const r of results.filter((r) => r.status === 409))
    expect(r.body).toMatchObject({ error: { code: 'SKU_TAKEN' } });
  const [winner] = (await list()).data;
  if (!winner) throw new Error('No winner');
  await archive(winner.id).expect(200);
  await authorized(request(app).post(admin))
    .send({ ...input, sku: 'abc' })
    .expect(409);
  expect(await db.collection('products').countDocuments()).toBe(1);
});

test('creation and patch reject mass assignment, malformed values and inventory or sale fields', async () => {
  const item = await create();
  for (const field of [
    { name: ' ' },
    { sku: undefined },
    { priceMinor: -1 },
    { priceMinor: 0.5 },
    { priceMinor: Number.MAX_SAFE_INTEGER + 1 },
    { images: ['file:///secret'] },
    { currency: 'USD' },
    { category: {} },
    { createdBy: adminId },
    { updatedBy: adminId },
    { archivedAt: null },
    { slug: 'x' },
    { status: 'ACTIVE' },
    { stock: 0 },
    { inventory: 1 },
    { salePrice: 1 },
    { unknown: 1 },
    { $set: { name: 'x' } },
  ]) {
    const response = await authorized(request(app).post(admin))
      .send({ ...input, ...field })
      .expect(400);
    expect(response.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    await edit(item.id, field).expect(400);
  }
  for (const body of [
    {},
    { sku: 'CHANGE' },
    { currency: 'INR' },
    { revision: 0 },
    { name: 'x', sku: item.sku },
  ])
    await edit(item.id, body).expect(400);
  await archive(item.id).send({ updatedBy: otherId }).expect(400);
  await archive(item.id).type('text').send('unexpected').expect(400);
  await restore(item.id).send({ status: 'ACTIVE' }).expect(400);
  expect(one(await edit(item.id, { priceMinor: 2 }).expect(200))).toMatchObject({
    sku: item.sku,
    name: item.name,
  });
});

test('driver failures return a safe dependency error with a matching request ID', async () => {
  const read = jest
    .spyOn(products, 'listPublic')
    .mockRejectedValueOnce(new mongo.MongoNetworkError('private database details'));
  try {
    const result = await request(app).get(root).expect(503);
    expect(result.body).toMatchObject({
      error: { code: 'UNAVAILABLE' },
      requestId: result.headers['x-request-id'],
    });
    expect(result.text).not.toMatch(/private database details|MongoNetworkError|stack/);
  } finally {
    read.mockRestore();
  }
});

test('revision exhaustion rejects further writes without overflowing the int32 counter', async () => {
  const item = await create();
  const collection = db.collection('products');
  await collection.updateOne({ sku: item.sku }, { $set: { revision: 2147483646 } });
  await edit(item.id, { priceMinor: 2147483647 }).expect(200);
  for (const result of [
    await edit(item.id, { priceMinor: 1 }).expect(409),
    await archive(item.id).expect(409),
  ]) {
    expect(result.body).toMatchObject({ error: { code: 'PRODUCT_CONFLICT' } });
  }
  expect(await collection.findOne({ sku: item.sku })).toMatchObject({
    revision: 2147483647,
    status: 'ACTIVE',
    priceMinor: 2147483647,
  });
});

test('detail, edit, archive and restore distinguish malformed and missing identifiers', async () => {
  for (const [id, status] of [
    ['invalid', 400],
    ['%FF', 400],
    [new Types.ObjectId().toHexString(), 404],
  ] as const) {
    await request(app)
      .get(root + '/' + id)
      .expect(status);
    await edit(id, { name: 'new' }).expect(status);
    await archive(id).expect(status);
    await restore(id).expect(status);
  }
});

test('every admin route requires an active ADMIN before validating product fields', async () => {
  for (const [method, path] of [
    ['get', admin],
    ['post', admin],
    ['patch', admin + '/bad'],
    ['delete', admin + '/bad'],
    ['patch', admin + '/bad/restore'],
    ['post', root],
    ['patch', root + '/bad'],
    ['post', root + '/bad/archive'],
  ] as const) {
    await request(app)[method](path).expect(401);
    await authorized(request(app)[method](path), customer).expect(403);
  }
  expect(await db.collection('products').countDocuments()).toBe(0);
});

test('invalid, expired, revoked and disabled grants cannot access the admin catalog', async () => {
  const login = async () => auth.login({ email: account('disabled').email, password });
  const first = await login();
  const identity = await auth.authenticate(first.data.accessToken);
  const expired = jwt.sign(
    { purpose: 'access', sid: identity.sessionId },
    Buffer.from(config.JWT_ACCESS_SECRET, 'base64url'),
    {
      subject: identity.user.id,
      issuer: config.JWT_ISSUER,
      audience: config.JWT_AUDIENCE,
      jwtid: randomUUID(),
      expiresIn: -1,
    },
  );
  await authorized(request(app).get(admin), 'invalid').expect(401);
  await authorized(request(app).get(admin), expired).expect(401);
  await auth.logout(first.refreshToken);
  await authorized(request(app).get(admin), first.data.accessToken).expect(401);
  const second = await login();
  await db
    .collection('users')
    .updateOne({ _id: new Types.ObjectId(identity.user.id) }, { $set: { status: 'DISABLED' } });
  await authorized(request(app).post(admin), second.data.accessToken).send(input).expect(401);
});

test('archive and restore are idempotent and preserve the first successful actor and timestamp', async () => {
  const item = one(await authorized(request(app).post(root)).send(input).expect(201));
  await authorized(request(app).patch(root + '/' + item.id))
    .send({ priceMinor: 200 })
    .expect(200);
  const archived = one(
    await authorized(request(app).post(root + '/' + item.id + '/archive'), otherToken).expect(200),
  );
  expect(archived).toMatchObject({
    status: 'ARCHIVED',
    updatedBy: otherId,
    createdBy: adminId,
    priceMinor: 200,
  });
  expect(archived.archivedAt).toEqual(expect.any(String));
  expect(one(await archive(item.id).expect(200))).toEqual(archived);
  expect((await edit(item.id, { name: 'X' }).expect(409)).body).toMatchObject({
    error: { code: 'PRODUCT_ARCHIVED' },
  });
  await request(app)
    .get(root + '/' + item.id)
    .expect(404);
  expect((await list({ search: 'iphone' })).data).toEqual([]);
  const adminList = async (status: string) =>
    z.object({ data: z.array(adminSchema) }).parse(
      (
        await authorized(request(app).get(admin))
          .query({
            status,
            brand: 'APPLE',
            category: 'smartphones',
            minPrice: 200,
            search: 'ip',
            sortBy: 'price',
            limit: 1,
          })
          .expect(200)
      ).body,
    ).data;
  expect(await adminList('ACTIVE')).toEqual([]);
  expect(await adminList('ALL')).toEqual([archived]);
  expect(await adminList('ARCHIVED')).toEqual([archived]);
  const restored = one(await restore(item.id).expect(200));
  expect(restored).toMatchObject({
    status: 'ACTIVE',
    archivedAt: null,
    updatedBy: adminId,
    createdAt: item.createdAt,
    createdBy: adminId,
  });
  expect(one(await restore(item.id, otherToken).expect(200))).toEqual(restored);
  await request(app)
    .get(root + '/' + item.id)
    .expect(200);
  expect((await list()).data[0]?.id).toBe(item.id);
  expect(await db.collection('products').findOne({ sku: item.sku })).toMatchObject({ revision: 3 });
});

test('a competing edit either precedes the archive or loses without changing the archived document', async () => {
  const item = await create();
  const [edited, archived] = await Promise.all([
    edit(item.id, { priceMinor: 42 }),
    archive(item.id, otherToken).expect(200),
  ]);
  expect([200, 409]).toContain(edited.status);
  const stored = await db.collection('products').findOne({ sku: item.sku });
  expect(stored).toMatchObject({
    status: 'ARCHIVED',
    updatedBy: new Types.ObjectId(otherId),
    revision: edited.status === 200 ? 2 : 1,
    priceMinor: edited.status === 200 ? 42 : item.priceMinor,
  });
  expect(one(archived).priceMinor).toBe(stored?.priceMinor);
  await edit(item.id, { name: 'X' }).expect(409);
  expect(await db.collection('products').findOne({ sku: item.sku })).toEqual(stored);
});

test('literal normalized prefixes, labels and inclusive price ranges apply before pagination', async () => {
  const first = await create();
  const second = await create({
    ...input,
    sku: 'BLUE',
    priceMinor: 500,
    name: 'Apple iPhone 16 Blue',
  });
  await create({
    ...input,
    sku: 'OTHER',
    priceMinor: 400,
    name: '.* [XL] Plus',
    brand: 'Other',
    category: 'Other',
  });
  for (const search of [' ipHoNe ', 'APPLE', 'smartph'])
    expect((await list({ search })).data).toHaveLength(2);
  for (const search of ['.*', '.* [', '[XL]'])
    expect((await list({ search })).data.map((x) => x.sku)).toEqual(['OTHER']);
  for (const query of [
    { search: 'apple-ip' },
    { q: 'Apple iPhone 16', minPrice: 501 },
    { search: 'iphone', category: 'SMARTPHONES', brand: 'apple', minPrice: 501, maxPrice: 6999900 },
  ]) {
    expect((await list(query)).data.map((x) => x.id)).toEqual([first.id]);
  }
  expect((await list({ maxPrice: 500 })).data).toHaveLength(2);
  expect((await list({ category: 'other' })).data.map((x) => x.sku)).toEqual(['OTHER']);
  expect((await list({ brand: 'apple' })).data).toHaveLength(2);
  expect((await list({ q: 'iphone' })).data).toEqual([]);
  const last = await list({ search: 'iph', limit: 1, page: 2 });
  expect(last.meta).toEqual({ limit: 1, page: 2, hasNext: false });
  expect(last.data.map((x) => x.id)).toEqual([second.id]);
  expect(await list({ search: 'absent' })).toEqual({
    data: [],
    meta: { page: 1, limit: 20, hasNext: false },
  });
});

test('structured queries, unknown operators and invalid page, search and sort inputs fail at HTTP boundary', async () => {
  for (const query of [
    'search=',
    'q=a&q=b',
    'brand[$ne]=x',
    'category=a&category=b',
    'page=0',
    'limit=101',
    'minPrice=2&maxPrice=1',
    'sortBy=$gt',
    'sortOrder=up',
    'status=ARCHIVED',
    'search=' + 'a'.repeat(121),
    '$where=true',
  ]) {
    await request(app)
      .get(root + '?' + query)
      .expect(400);
  }
  await authorized(request(app).get(admin + '?status=HIDDEN')).expect(400);
});

test('development seed skips existing SKUs, refuses production and supplies deterministic sortable pages', async () => {
  const seed = (mode: string, email = account('operator').email) =>
    spawnSync(process.execPath, ['--import', 'tsx', 'src/scripts/seed-products.ts'], {
      env: { ...process.env, ...testEnv, MONGODB_URI: uri, ADMIN_EMAIL: email, NODE_ENV: mode },
      encoding: 'utf8',
      timeout: 15000,
    });
  expect(seed('production').status).toBe(1);
  expect(seed('development', account('customer').email).status).toBe(1);
  expect(await db.collection('products').countDocuments()).toBe(0);
  const existing = await create({ ...input, sku: 'DEMO-IP16', priceMinor: 1 });
  expect(seed('development').status).toBe(0);
  expect(seed('development').stdout).toContain('"skipped":30');
  expect(
    await db.collection('products').countDocuments({ createdBy: new Types.ObjectId(adminId) }),
  ).toBe(30);
  expect((await list({ minPrice: 1, maxPrice: 1 })).data[0]?.id).toBe(existing.id);
  const first = await list();
  expect(first.meta).toEqual({ page: 1, limit: 20, hasNext: true });
  expect(first.data).toHaveLength(20);
  const all = await list({ limit: 100 });
  expect(all.data).toEqual([...first.data, ...(await list({ page: 2 })).data]);
  expect(all.data).toHaveLength(30);
  for (const sortBy of ['price', 'createdAt', 'name']) {
    const asc = (await list({ sortBy, limit: 100 })).data;
    const desc = (await list({ sortBy, sortOrder: 'desc', limit: 100 })).data;
    expect(desc).toEqual([...asc].reverse());
    const ids = await db
      .collection('products')
      .find()
      .sort({
        [sortBy === 'price' ? 'priceMinor' : sortBy === 'name' ? 'nameKey' : 'createdAt']: 1,
        _id: 1,
      })
      .toArray();
    expect(asc.map((x) => x.id)).toEqual(ids.map((x) => x._id.toHexString()));
    if (sortBy === 'price')
      expect((await list({ sortBy, page: 2, limit: 7 })).data).toEqual(asc.slice(7, 14));
  }
}, 60000);
