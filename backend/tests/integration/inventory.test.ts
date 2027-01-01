import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mongo, Types, type Connection } from 'mongoose';
import request from 'supertest';
import { z } from 'zod';
import { createApp } from '../../src/app';
import { connectDatabase } from '../../src/infrastructure/database/mongodb';
import { createLogger } from '../../src/infrastructure/logger/logger';
import { createAuth, type Auth } from '../../src/modules/auth/auth.service';
import { createProducts, type Products } from '../../src/modules/products/product.service';
import { newProduct } from '../../src/modules/products/product.validation';
import { productRoutes } from '../../src/modules/products/product.routes';
import { createUsers } from '../../src/modules/users/user.service';
import { inventoryRoutes } from '../../src/modules/inventory/inventory.routes';
import { applyReservation, prepareAdjustment } from '../../src/modules/inventory/inventory.service';
import { backfillInventory } from '../../src/modules/inventory/inventory.backfill';
import { reconcileInventory } from '../../src/modules/inventory/inventory.reconciliation';
import { config, testEnv } from '../helpers/config';

jest.setTimeout(90000);
const database = 'quickkart_test_' + randomUUID().replaceAll('-', '');
const uri = config.MONGODB_URI.replace('/quickkart_test?', '/' + database + '?');
const logger = createLogger(config, { write: () => {} });
let db: Connection;
let auth: Auth;
let products: Products;
let app: ReturnType<typeof createApp>;
const password = randomBytes(20).toString('hex');
let adminId: string;
let admin: string;
let other: string;
let customer: string;
const root = '/api/v1/admin/inventory';
const publicRoot = '/api/v1/products';
const ready = () => Promise.resolve(true);
const signed = (test: request.Test, token = admin) => test.auth(token, { type: 'bearer' });
const get = (path = '', token = admin) => signed(request(app).get(root + path), token);
const post = (id: string) => request(app).post(root + '/' + id + '/adjustments');
const body = (units: number) => ({
  type: units > 0 ? 'STOCK_IN' : 'STOCK_OUT',
  quantity: Math.abs(units),
  reason: 'Delivery or return',
});
const adjust = (id: string, units: number, key: string = randomUUID(), token = admin) =>
  signed(post(id), token).set('Idempotency-Key', key).send(body(units));
const create = (name = 'Phone', sku: string = randomUUID()) =>
  products.create(newProduct.parse({ name, sku, priceMinor: 100 }), adminId);
const buckets = () => db.collection('inventory');
const ledger = () => db.collection('inventoryMovements');
const target = (id: string) => ({ productId: new Types.ObjectId(id), saleId: null });
const code = (r: request.Response) =>
  z.object({ error: z.object({ code: z.string() }) }).parse(r.body).error.code;
const movement = z.object({
  data: z.object({
    id: z.string(),
    revision: z.number(),
    balanceAfter: z.object({ available: z.number() }),
  }),
});
const login = async (name: string) =>
  (await auth.login({ email: name + '@example.test', password })).data.accessToken;
beforeAll(async () => {
  db = await connectDatabase(uri + '&monitorCommands=true', logger);
  if (db.name !== database || !/^quickkart_test_[a-f0-9]{32}$/.test(database))
    throw Error('Refusing non-test database');
  auth = await createAuth(config, db);
  products = await createProducts(db);
  app = createApp(
    config,
    logger,
    { mongodb: ready, redis: ready, isStopping: () => false },
    undefined,
    productRoutes(auth, products),
    inventoryRoutes(auth, db),
  );
  const users = await createUsers(db);
  for (const name of ['operator', 'other', 'customer', 'disabled', 'revoked']) {
    const user = await users.create(
      { name, email: name + '@example.test', password },
      name === 'customer' ? 'CUSTOMER' : 'ADMIN',
    );
    if (name === 'operator') adminId = user.id;
  }
  admin = await login('operator');
  other = await login('other');
  customer = await login('customer');
});
beforeEach(async () => {
  if (db.name !== database) throw Error('Refusing non-test database');
  for (const name of ['inventoryMovements', 'inventory', 'products'])
    await db.collection(name).deleteMany({});
});
afterAll(async () => {
  try {
    if (db?.name === database && /^quickkart_test_[a-f0-9]{32}$/.test(database))
      await db.dropDatabase();
  } finally {
    await db?.destroy();
  }
});

async function verify(id: string, available: number, revision: number) {
  expect(await buckets().findOne(target(id))).toMatchObject({
    available,
    reserved: 0,
    sold: 0,
    revision,
  });
  expect(await ledger().countDocuments(target(id))).toBe(revision);
  expect(await reconcileInventory(db)).toMatchObject({
    discrepancies: 0,
    stored: String(available),
    adjusted: String(available),
  });
}

test('A: 200 distinct competing removals consume exactly 100 available units', async () => {
  const { id } = await create();
  await adjust(id, 100).expect(201);
  const results = await Promise.all(Array.from({ length: 200 }, () => adjust(id, -1)));
  const outcomes = results.reduce<Record<string, number>>((map, r) => {
    const name = r.status === 201 ? 'success' : r.status + '-' + code(r);
    map[name] = (map[name] ?? 0) + 1;
    return map;
  }, {});
  expect(outcomes).toEqual({ success: 100, '409-INSUFFICIENT_STOCK': 100 });
  expect(await ledger().countDocuments({ units: -1 })).toBe(100);
  expect(await ledger().countDocuments({ 'balanceAfter.available': { $lt: 0 } })).toBe(0);
  await verify(id, 0, 101);
});

test('B: 50 duplicate additions return one original movement and 49 replays', async () => {
  const { id } = await create();
  const key = randomUUID();
  const results = await Promise.all(Array.from({ length: 50 }, () => adjust(id, 10, key)));
  expect(results.map((r) => r.status)).toEqual(Array<number>(50).fill(201));
  expect(results.filter((r) => r.get('Idempotency-Replayed') === 'true')).toHaveLength(49);
  expect(new Set(results.map((r) => movement.parse(r.body).data.id)).size).toBe(1);
  await verify(id, 10, 1);
});

test('C: forced ledger failure aborts quantity, revision, product guard and key binding; a retry succeeds', async () => {
  const { id } = await create();
  await adjust(id, 12).expect(201);
  const key = randomUUID();
  const before = await buckets().findOne(target(id));
  const previous = await db.collection('products').findOne({ _id: new Types.ObjectId(id) });
  const index = await ledger().createIndex({ productId: 1 }, { unique: true });
  try {
    const failed = await adjust(id, -2, key).expect(500);
    expect(code(failed)).toBe('INVENTORY_INCONSISTENT');
    expect(failed.text).not.toMatch(/E11000|keyHash|MongoServerError/);
    expect(await buckets().findOne(target(id))).toEqual(before);
    expect(await db.collection('products').findOne({ _id: new Types.ObjectId(id) })).toEqual(
      previous,
    );
    await verify(id, 12, 1);
  } finally {
    await ledger().dropIndex(index);
  }
  const retry = await adjust(id, -2, key).expect(201);
  expect(retry.get('Idempotency-Replayed')).toBe('false');
  await verify(id, 10, 2);
});

test('D: 100 concurrent distinct additions produce 100 revisions and no lost updates', async () => {
  const { id } = await create();
  const results = await Promise.all(Array.from({ length: 100 }, () => adjust(id, 1)));
  expect(results.filter((r) => r.status !== 201).map((r) => code(r))).toEqual([]);
  expect(new Set(results.map((r) => movement.parse(r.body).data.revision)).size).toBe(100);
  await verify(id, 100, 100);
});

test('E: concurrent initializers backfill one archived product without replacing existing balances', async () => {
  const existing = await create();
  await adjust(existing.id, 12).expect(201);
  const old = await create();
  await products.transition(old.id, 'ARCHIVED', adminId);
  await buckets().deleteOne(target(old.id));
  expect(await backfillInventory(db, true)).toMatchObject({
    scanned: 2,
    missing: 1,
    created: 0,
    skipped: 1,
  });
  const runs = await Promise.all(Array.from({ length: 10 }, () => backfillInventory(db, false)));
  expect(runs.reduce((n, r) => n + r.created, 0)).toBe(1);
  expect(runs.every((r) => r.failed === 0)).toBe(true);
  expect(await buckets().countDocuments(target(old.id))).toBe(1);
  expect(await buckets().findOne(target(old.id))).toMatchObject({ available: 0, revision: 0 });
  expect(await backfillInventory(db, false)).toMatchObject({ scanned: 2, skipped: 2, created: 0 });
  await verify(existing.id, 12, 1);
});

test('initialization and SKU failures roll back the whole create, and validators protect raw writes', async () => {
  const { id, sku } = await create();
  await verify(id, 0, 0);
  const bucket = await buckets().findOne(target(id));
  if (!bucket) throw Error('Missing bucket');
  await expect(buckets().insertOne({ ...bucket, _id: new Types.ObjectId() })).rejects.toMatchObject(
    { code: 11000 },
  );
  for (const field of [
    { available: -1 },
    { reserved: 1 },
    { sold: 1 },
    { available: 1.1 },
    { available: 2147483648 },
    { revision: -1 },
  ]) {
    await expect(buckets().updateOne(target(id), { $set: field })).rejects.toMatchObject({
      code: 121,
    });
  }
  await expect(create('Duplicate', sku)).rejects.toMatchObject({ code: 'SKU_TAKEN' });
  const index = await buckets().createIndex({ revision: 1 }, { unique: true });
  try {
    await expect(create('Rollback')).rejects.toMatchObject({ code: 11000 });
  } finally {
    await buckets().dropIndex(index);
  }
  expect(await db.collection('products').countDocuments()).toBe(1);
  expect(await buckets().countDocuments()).toBe(1);
  expect(await ledger().countDocuments()).toBe(0);
});

test('authorization checks run before inventory reads and adjustments', async () => {
  const { id } = await create();
  await post(id).expect(401);
  await request(app).get(root).expect(401);
  await adjust(id, 1, randomUUID(), customer).expect(403);
  for (const path of ['', '/' + id, '/' + id + '/movements']) await get(path, customer).expect(403);
  const disabled = await login('disabled');
  await db
    .collection('users')
    .updateOne({ email: 'disabled@example.test' }, { $set: { status: 'DISABLED' } });
  await adjust(id, 1, randomUUID(), disabled).expect(401);
  const revoked = await auth.login({ email: 'revoked@example.test', password });
  await auth.logout(revoked.refreshToken);
  await adjust(id, 1, randomUUID(), revoked.data.accessToken).expect(401);
  await verify(id, 0, 0);
});

test('strict inputs, int32 bounds and failed requests do not bind keys', async () => {
  const { id } = await create();
  expect(code(await signed(post(id)).send(body(1)).expect(400))).toBe('IDEMPOTENCY_KEY_REQUIRED');
  await adjust(id, 1, 'bad').expect(400);
  await adjust('oops', 1).expect(400);
  const missing = new Types.ObjectId().toHexString();
  expect(code(await adjust(missing, 1).expect(404))).toBe('PRODUCT_NOT_FOUND');
  for (const patch of [
    { quantity: 0 },
    { quantity: -1 },
    { quantity: 0.1 },
    { quantity: Number.MAX_SAFE_INTEGER + 1 },
    { quantity: '2' },
    { reason: ' ' },
    { reason: 'abc\nxyz' },
    { reason: 'a'.repeat(201) },
    { adminId },
    { saleId: null },
    { type: 'CONFIRM' },
    { reserved: 1 },
    { sold: 1 },
    { balanceAfter: 0 },
  ]) {
    await signed(post(id))
      .set('Idempotency-Key', randomUUID())
      .send({ ...body(1), ...patch })
      .expect(400);
  }
  const key = randomUUID();
  await adjust(id, -1, key).expect(409);
  await adjust(id, 2147483647).expect(201);
  expect(code(await adjust(id, 1).expect(409))).toBe('INVENTORY_LIMIT_EXCEEDED');
  await adjust(id, -1, key).expect(201);
  await verify(id, 2147483646, 2);
});

test('normalized replay survives later changes and archival, while conflicts respect product and actor scope', async () => {
  const { id } = await create();
  const second = await create();
  const key = randomUUID();
  const first = await adjust(id, 7, key).expect(201);
  expect(first.text).not.toMatch(/keyHash|idempotency|_id/);
  await adjust(id, 3, key, other).expect(201);
  await adjust(id, -2).expect(201);
  await products.transition(id, 'ARCHIVED', adminId);
  const replay = await signed(request(app).post('/api/v1/inventory/adjustments'))
    .set('Idempotency-Key', key)
    .send({ productId: id.toUpperCase(), units: 7, reason: ' Delivery or return ' })
    .expect(201);
  expect(movement.parse(replay.body).data).toEqual(movement.parse(first.body).data);
  expect(replay.body).toMatchObject({
    data: { balanceBefore: { available: 0 }, balanceAfter: { available: 7 } },
  });
  for (const result of [
    await adjust(id, 8, key).expect(409),
    await adjust(second.id, 7, key).expect(409),
    await signed(post(id))
      .set('Idempotency-Key', key)
      .send({ ...body(7), reason: 'Different' })
      .expect(409),
  ])
    expect(code(result)).toBe('IDEMPOTENCY_CONFLICT');
  expect(code(await adjust(id, 1).expect(409))).toBe('PRODUCT_ARCHIVED');
  await request(app)
    .get(publicRoot + '/' + id)
    .expect(404);
  await verify(id, 8, 3);
});

test('the unique key resolves races between different products without committing the losing balance', async () => {
  const a = await create();
  const b = await create();
  const key = randomUUID();
  const results = await Promise.all([adjust(a.id, 5, key), adjust(b.id, 1, key)]);
  expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  expect(await ledger().countDocuments()).toBe(1);
  expect(await buckets().countDocuments({ revision: 0, available: 0 })).toBe(1);
  expect((await reconcileInventory(db)).discrepancies).toBe(0);
});

test('archive serializes with an adjustment and permanently blocks subsequent writes until restore', async () => {
  const { id } = await create();
  const [result] = await Promise.all([
    adjust(id, 1),
    signed(request(app).delete('/api/v1/admin/products/' + id)).expect(200),
  ]);
  expect([201, 409]).toContain(result.status);
  if (result.status === 409) expect(code(result)).toBe('PRODUCT_ARCHIVED');
  await adjust(id, 1).expect(409);
  const committed = result.status === 201 ? 1 : 0;
  await verify(id, committed, committed);
});

test('general availability is nullable before backfill and does not disclose the counters', async () => {
  const { id } = await create();
  const detail = () =>
    request(app)
      .get(publicRoot + '/' + id)
      .expect(200);
  expect((await detail()).body).toMatchObject({ data: { available: false } });
  await buckets().deleteOne(target(id));
  expect((await detail()).body).toMatchObject({ data: { available: null } });
  expect(code(await get('/' + id).expect(404))).toBe('INVENTORY_NOT_FOUND');
  expect(code(await adjust(id, 1).expect(404))).toBe('INVENTORY_NOT_FOUND');
  await backfillInventory(db, false);
  await adjust(id, 24).expect(201);
  expect((await detail()).body).toMatchObject({ data: { available: true } });
  const list = await request(app).get(publicRoot).expect(200);
  expect(list.body).toMatchObject({ data: [{ available: true }] });
  expect(list.text).not.toMatch(/reserved|sold|adminId|balanceAfter|inventoryId|createdBy/);
});

test('joined catalog and movement history apply filters before deterministic pagination', async () => {
  const { id } = await create('Smart Phone', 'PHONE-001');
  const empty = await create('Tablet', 'TAB-001');
  await adjust(id, 10).expect(201);
  await adjust(id, -2).expect(201);
  await adjust(id, -5).expect(201);
  await products.transition(empty.id, 'ARCHIVED', adminId);
  const low = await get('?search=phone-0&stock=LOW&sortBy=available&sortOrder=desc').expect(200);
  expect(low.body).toMatchObject({
    data: [{ productId: id, sku: 'PHONE-001', available: 3, bucketType: 'GENERAL' }],
  });
  expect((await get('?status=ARCHIVED&stock=OUT')).body).toMatchObject({
    data: [{ productId: empty.id }],
  });
  expect((await get('?limit=1&sortBy=name&page=2')).body).toMatchObject({
    data: [{ productId: empty.id }],
    meta: { hasNext: false },
  });
  expect((await get('/' + id)).body).toMatchObject({ data: { revision: 3, available: 3 } });
  const path = '/' + id + '/movements';
  const first = await get(path + '?limit=1&type=STOCK_OUT').expect(200);
  expect(first.body).toMatchObject({
    data: [
      {
        revision: 3,
        units: -5,
        adminId,
        balanceBefore: { available: 8 },
        balanceAfter: { available: 3 },
      },
    ],
    meta: { hasNext: true },
  });
  expect(first.text).not.toMatch(/keyHash/);
  expect((await get(path + '?page=2&limit=1&type=STOCK_OUT')).body).toMatchObject({
    data: [{ revision: 2 }],
    meta: { hasNext: false },
  });
  expect(
    (await get(path + '?from=2000-01-01T00:00:00Z&to=2001-01-01T00:00:00Z')).body,
  ).toMatchObject({ data: [] });
  await get(path + '?from=2002-01-01T00:00:00Z&to=2001-01-01T00:00:00Z').expect(400);
  for (const query of [
    '?sortBy=$ne',
    '?stock=unknown',
    '?status[$ne]=X',
    '?limit=101',
    '?page=0',
    '?search=a&search=b',
  ])
    await get(query).expect(400);
  await signed(request(app).get('/api/v1/inventory/movements?productId=' + id)).expect(200);
  await signed(request(app).get('/api/v1/inventory?productId=' + id)).expect(200);
});

test('sale primitives require a caller transaction, matching hold and exactly one terminal effect', async () => {
  const { id } = await create();
  const saleId = new Types.ObjectId();
  const request = {
    productId: id,
    saleId: saleId.toHexString(),
    orderId: new Types.ObjectId().toHexString(),
    quantity: 2,
  };
  const session = await db.startSession();
  try {
    await expect(applyReservation(db, session, 'RESERVE', request)).rejects.toThrow(
      'require a transaction',
    );
  } finally {
    await session.endSession();
  }
  // A test-only allocation. Phase 06 will create sale buckets with a transfer.
  const bucket = {
    ...target(id),
    saleId,
    available: 4,
    reserved: 0,
    sold: 0,
    revision: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  await buckets().insertOne({ ...bucket });
  await expect(
    buckets().insertOne({ ...bucket, productId: new Types.ObjectId() }),
  ).rejects.toMatchObject({ code: 11000 });
  const run = (kind: 'RESERVE' | 'CONFIRM' | 'CANCEL' | 'EXPIRE', value = request) =>
    db.transaction((session) => applyReservation(db, session, kind, value));
  await run('RESERVE');
  await expect(run('RESERVE')).rejects.toMatchObject({ code: 'INVENTORY_CONFLICT' });
  await expect(
    run('CONFIRM', { ...request, orderId: new Types.ObjectId().toHexString() }),
  ).rejects.toMatchObject({ code: 'INVENTORY_CONFLICT' });
  await expect(run('CANCEL', { ...request, quantity: 1 })).rejects.toMatchObject({
    code: 'INVENTORY_CONFLICT',
  });
  await expect(
    run('RESERVE', { ...request, quantity: 3, orderId: new Types.ObjectId().toHexString() }),
  ).rejects.toMatchObject({ code: 'INSUFFICIENT_STOCK' });
  await adjust(id, -1).expect(409);
  await adjust(id, 2147483644).expect(409);
  expect(await buckets().findOne({ saleId })).toMatchObject({ available: 2, reserved: 2, sold: 0 });
  const terminal = await Promise.allSettled([run('CONFIRM'), run('CANCEL'), run('EXPIRE')]);
  expect(terminal.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(await ledger().countDocuments({ saleId })).toBe(2);
  await expect(run('CANCEL')).rejects.toMatchObject({ code: 'INVENTORY_CONFLICT' });
  const confirmed = await ledger().countDocuments({ saleId, kind: 'CONFIRM' });
  expect(await buckets().findOne({ saleId })).toMatchObject({
    available: 4 - confirmed * 2,
    reserved: 0,
    sold: confirmed * 2,
  });
  for (const kind of ['CONFIRM', 'CANCEL'] as const) {
    const hold = { ...request, quantity: 1, orderId: new Types.ObjectId().toHexString() };
    const before = await run('RESERVE', hold);
    const result = await run(kind, hold);
    expect(result.balanceAfter).toEqual(
      kind === 'CANCEL'
        ? before.balanceBefore
        : {
            available: before.balanceAfter.available,
            reserved: 0,
            sold: before.balanceAfter.sold + 1,
          },
    );
  }
});

test('reconciliation sees one snapshot under concurrent adjustments and flags corruption without changing records', async () => {
  const { id } = await create();
  const [report] = await Promise.all([
    reconcileInventory(db),
    ...Array.from({ length: 12 }, () => adjust(id, 1).expect(201)),
  ]);
  expect(report.discrepancies).toBe(0);
  await verify(id, 12, 12);
  await ledger().deleteOne({ ...target(id), revision: 2 });
  await buckets().updateOne(
    target(id),
    { $set: { available: -3 } },
    { bypassDocumentValidation: true },
  );
  const before = await buckets().findOne(target(id));
  const check = await reconcileInventory(db);
  expect(check.counts).toMatchObject({
    REVISION_MISMATCH: 1,
    BALANCE_MISMATCH: 1,
    INVALID_BALANCE: 1,
    PRODUCT_TOTAL: 1,
  });
  expect(check.counts.REVISION_GAP).toBeGreaterThan(0);
  expect(await buckets().findOne(target(id))).toEqual(before);
  expect(await ledger().countDocuments()).toBe(11);
  await buckets().deleteOne(target(id));
  expect((await reconcileInventory(db)).counts).toMatchObject({
    MISSING_GENERAL: 1,
    ORPHAN_MOVEMENT: 11,
  });
  expect((await backfillInventory(db, false)).failed).toBe(1);
  expect(await buckets().countDocuments()).toBe(0);
});

test('reconciliation detects duplicate historical key references and orphan buckets in a damaged fixture', async () => {
  const { id } = await create();
  await adjust(id, 1).expect(201);
  await adjust(id, 1).expect(201);
  const collection = ledger();
  const index = 'adminId_1_kind_1_keyHash_1';
  const original = await collection.findOne({ revision: 1 });
  if (!original || typeof original.keyHash !== 'string') throw Error('Missing test movement');
  await collection.dropIndex(index);
  try {
    await collection.updateOne({ revision: 2 }, { $set: { keyHash: original.keyHash } });
    await db.collection('products').deleteOne({ _id: new Types.ObjectId(id) });
    const report = await reconcileInventory(db);
    expect(report.counts).toMatchObject({ DUPLICATE_REFERENCE: 1, ORPHAN_BUCKET: 1 });
    expect(JSON.stringify(report)).not.toContain(original.keyHash);
  } finally {
    await collection.deleteMany(target(id));
    await collection.createIndex(
      { adminId: 1, kind: 1, keyHash: 1 },
      { unique: true, partialFilterExpression: { kind: 'ADJUST' } },
    );
  }
});

test('operator commands support dry run, repeatable seed, production refusal and integrity exit codes', async () => {
  const run = (operation: string, mode = 'development', ...args: string[]) => {
    const cmd =
      operation === 'products'
        ? ['src/scripts/seed-products.ts']
        : ['src/scripts/inventory.ts', operation, ...args];
    return spawnSync(process.execPath, ['--import', 'tsx', ...cmd], {
      env: {
        ...process.env,
        ...testEnv,
        NODE_ENV: mode,
        MONGODB_URI: uri,
        ADMIN_EMAIL: 'operator@example.test',
      },
      encoding: 'utf8',
      timeout: 30000,
    });
  };
  const user = await create('User product', 'DEMO-DA2');
  const legacy = await create('Legacy');
  await buckets().deleteOne(target(legacy.id));
  expect(run('backfill', 'development', '--dry-run').status).toBe(0);
  expect(await buckets().countDocuments()).toBe(1);
  expect(run('reconcile').status).toBe(2);
  expect(run('backfill').status).toBe(0);
  expect(run('backfill').stdout).toContain('"created":0');
  expect(run('products').status).toBe(0);
  expect(await buckets().countDocuments()).toBe(31);
  expect(run('seed', 'production').status).toBe(1);
  expect(await ledger().countDocuments()).toBe(0);
  const fixture = await db.collection('products').findOne({ sku: 'DEMO-S24' });
  if (!fixture) throw Error('Missing fixture');
  await db.collection('products').updateOne({ _id: fixture._id }, { $unset: { demoSeed: '' } });
  const legacyId = fixture._id.toHexString();
  const existing = await db.collection('products').findOne({ sku: 'DEMO-PIX9' });
  if (!existing) throw Error('Missing second fixture');
  await adjust(existing._id.toHexString(), 15).expect(201);
  expect(run('seed').status).toBe(0);
  expect(await buckets().findOne(target(legacyId))).toMatchObject({ available: 0 });
  expect(run('seed', 'development', '--legacy-id=' + legacyId).status).toBe(0);
  expect(await buckets().findOne(target(legacyId))).toMatchObject({ available: 3 });
  await adjust(legacyId, -3).expect(201);
  const count = await ledger().countDocuments();
  expect(run('seed', 'development', '--legacy-id=' + legacyId).stdout).toContain('"inserted":0');
  expect(await ledger().countDocuments()).toBe(count);
  expect(await buckets().findOne(target(legacyId))).toMatchObject({ available: 0 });
  expect(await buckets().findOne(target(user.id))).toMatchObject({ available: 0 });
  expect(await buckets().findOne(target(existing._id.toHexString()))).toMatchObject({
    available: 15,
  });
  expect(run('reconcile').status).toBe(0);
}, 180000);

test('one inventory query enriches a whole catalog page', async () => {
  for (let i = 0; i < 5; i++) await create();
  const finds: string[] = [];
  const observe = (event: mongo.CommandStartedEvent) => {
    if (event.commandName === 'find' && typeof event.command.find === 'string')
      finds.push(event.command.find);
  };
  const client = db.getClient();
  client.on('commandStarted', observe);
  try {
    await request(app).get(publicRoot).expect(200);
    expect(finds).toEqual(['products', 'inventory']);
  } finally {
    client.off('commandStarted', observe);
  }
});

test('caller-owned adjustment aborts after both writes and can safely retry', async () => {
  const { id } = await create();
  const operation = prepareAdjustment(
    db,
    { productId: id, units: 5, reason: 'Opening' },
    adminId,
    randomUUID(),
  );
  await expect(
    db.transaction(async (session) => {
      await operation.apply(session);
      throw Error('Abort caller');
    }),
  ).rejects.toThrow('Abort caller');
  expect(await operation.recover()).toBeNull();
  await verify(id, 0, 0);
  const result = await db.transaction((session) => operation.apply(session));
  expect((await operation.recover())?.data).toEqual(result.data);
  await verify(id, 5, 1);
});

test('lost commit acknowledgments resolve by majority receipt lookup without repeating the adjustment', async () => {
  const { id } = await create();
  const session = await db.startSession();
  const commit = session.commitTransaction.bind(session);
  const unknown = new mongo.MongoNetworkError('test acknowledgment loss');
  unknown.addErrorLabel('UnknownTransactionCommitResult');
  const attempts = jest.spyOn(session, 'commitTransaction').mockImplementation(async () => {
    await commit();
    throw unknown;
  });
  const start = jest.spyOn(db, 'startSession').mockResolvedValueOnce(session);
  try {
    const key = randomUUID();
    await adjust(id, 7, key).expect(201);
    expect(attempts).toHaveBeenCalledTimes(3);
    await adjust(id, 7, key).expect(201);
    await verify(id, 7, 1);
  } finally {
    start.mockRestore();
    attempts.mockRestore();
    await session.endSession();
  }
});
