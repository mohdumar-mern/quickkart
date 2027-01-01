import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { Types, type Connection } from 'mongoose';
import request from 'supertest';
import { z } from 'zod';
import { createApp } from '../../src/app';
import { createLogger } from '../../src/infrastructure/logger/logger';
import { connectDatabase } from '../../src/infrastructure/database/mongodb';
import { createAuth, type Auth } from '../../src/modules/auth/auth.service';
import { createUsers } from '../../src/modules/users/user.service';
import { createProducts, type Products } from '../../src/modules/products/product.service';
import { productRoutes } from '../../src/modules/products/product.routes';
import { newProduct } from '../../src/modules/products/product.validation';
import { adjustStock, applyReservation } from '../../src/modules/inventory/inventory.service';
import { reconcileInventory } from '../../src/modules/inventory/inventory.reconciliation';
import { saleRoutes } from '../../src/modules/flash-sales/flash-sale.routes';
import { initializeSales, sales } from '../../src/modules/flash-sales/flash-sale.model';
import { advanceSale, lifecycle } from '../../src/modules/flash-sales/flash-sale.lifecycle';
import { config, testEnv } from '../helpers/config';

jest.setTimeout(90000);
const database = 'quickkart_test_' + randomUUID().replaceAll('-', '');
const uri = config.MONGODB_URI.replace('/quickkart_test?', '/' + database + '?');
const logger = createLogger(config, { write: () => {} });
let db: Connection, auth: Auth, products: Products, app: ReturnType<typeof createApp>;
const password = randomBytes(20).toString('hex');
let adminId: string, admin: string, customer: string, other: string;
const base = Date.parse('2030-01-01T00:00:00.000Z');
let time = base;
const clock = () => new Date(time);
const iso = (seconds: number) => new Date(base + seconds * 1000).toISOString();
const id = () => new Types.ObjectId().toHexString();
const root = '/api/v1/admin/flash-sales',
  pub = '/api/v1/flash-sales';
const login = async (name: string) => auth.login({ email: name + '@example.test', password });
beforeAll(async () => {
  db = await connectDatabase(uri, logger);
  if (db.name !== database || !/^quickkart_test_[a-f0-9]{32}$/.test(database))
    throw Error('Refusing non-test database');
  auth = await createAuth(config, db);
  products = await createProducts(db, clock);
  await initializeSales(db);
  const ready = () => Promise.resolve(true);
  app = createApp(
    config,
    logger,
    { mongodb: ready, redis: ready, isStopping: () => false },
    undefined,
    productRoutes(auth, products),
    undefined,
    saleRoutes(auth, db, clock),
  );
  const users = await createUsers(db);
  for (const name of ['admin', 'other', 'customer', 'disabled', 'revoked']) {
    const user = await users.create(
      { name, email: name + '@example.test', password },
      name === 'customer' ? 'CUSTOMER' : 'ADMIN',
    );
    if (name === 'admin') adminId = user.id;
  }
  admin = (await login('admin')).data.accessToken;
  other = (await login('other')).data.accessToken;
  customer = (await login('customer')).data.accessToken;
});
beforeEach(async () => {
  time = base;
  if (db.name !== database) throw Error('Refusing non-test database');
  for (const name of ['flashSales', 'inventoryMovements', 'inventory', 'products'])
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
const signed = (test: request.Test, token = admin) => test.auth(token, { type: 'bearer' });
const post = (body: object, key: string = randomUUID(), token = admin) =>
  signed(request(app).post(root), token).set('Idempotency-Key', key).send(body);
const cancel = (sale: string, key: string = randomUUID(), reason = 'Postponed') =>
  signed(request(app).post(root + '/' + sale + '/cancel'))
    .set('Idempotency-Key', key)
    .send({ reason });
const read = (path = '') => signed(request(app).get(root + path));
const error = (r: request.Response) =>
  z.object({ error: z.object({ code: z.string() }) }).parse(r.body).error.code;
const saleId = (r: request.Response) =>
  z.object({ data: z.object({ id: z.string() }) }).parse(r.body).data.id;
const stock = () => db.collection('inventory');
const ledger = () => db.collection('inventoryMovements');
const general = (productId: string) =>
  stock().findOne({ productId: new Types.ObjectId(productId), saleId: null });
const bucket = (sale: string) => stock().findOne({ saleId: new Types.ObjectId(sale) });
const input = (productId: string, allocatedQuantity = 30, start = 60, end = 120) => ({
  productId,
  allocatedQuantity,
  startsAt: iso(start),
  endsAt: iso(end),
  salePriceMinor: 800,
  name: 'Weekend',
});
async function fixture(units = 100) {
  const product = await products.create(
    newProduct.parse({ sku: randomUUID(), name: 'Phone', priceMinor: 1000 }),
    adminId,
  );
  if (units)
    await adjustStock(
      db,
      { productId: product.id, units, reason: 'Initial' },
      adminId,
      randomUUID(),
    );
  return product.id;
}
async function audit(total = 100) {
  expect(await reconcileInventory(db)).toMatchObject({
    discrepancies: 0,
    stored: String(total),
    adjusted: String(total),
  });
}
const run = (n: number, work: () => PromiseLike<unknown>) =>
  Promise.all(Array.from({ length: n }, work));
const settle = (sale: string) => advanceSale(db, new Types.ObjectId(sale), clock);
const create = async (product: string, quantity = 30) =>
  saleId(await post(input(product, quantity)).expect(201));

test('A: 20 overlapping requests serialize on one product', async () => {
  const product = await fixture();
  const results = await Promise.all(Array.from({ length: 20 }, () => post(input(product, 10))));
  expect(results.filter((r) => r.status === 201)).toHaveLength(1);
  expect(results.filter((r) => r.status === 409 && error(r) === 'FLASH_SALE_OVERLAP')).toHaveLength(
    19,
  );
  expect(await sales(db).countDocuments()).toBe(1);
  expect(await stock().countDocuments()).toBe(2);
  expect(await general(product)).toMatchObject({ available: 90 });
  expect(await stock().findOne({ saleId: { $ne: null } })).toMatchObject({ available: 10 });
  await audit();
});
test('B: 50 duplicate creates yield one debit, one credit, one receipt and 49 replays', async () => {
  const product = await fixture(),
    key = randomUUID();
  const results = await Promise.all(Array.from({ length: 50 }, () => post(input(product), key)));
  expect(results.every((r) => r.status === 201)).toBe(true);
  expect(results.filter((r) => r.get('Idempotency-Replayed') === 'true')).toHaveLength(49);
  expect(new Set(results.map(saleId)).size).toBe(1);
  expect(await sales(db).countDocuments()).toBe(1);
  expect(await ledger().countDocuments({ kind: 'ALLOCATE' })).toBe(2);
  expect(await general(product)).toMatchObject({ available: 70 });
  expect(await stock().findOne({ saleId: { $ne: null } })).toMatchObject({ available: 30 });
  await audit();
});
async function hold(productId: string, saleId: string, quantity: number, sold = false) {
  const request = { orderId: id(), productId, saleId, quantity };
  await db.transaction(async (session) => {
    await applyReservation(db, session, 'RESERVE', request);
    if (sold) await applyReservation(db, session, 'CONFIRM', request);
  });
  return request;
}
test('C: 20 concurrent settlements return only 18 and preserve 5 held and 7 sold', async () => {
  const product = await fixture(),
    sale = await create(product);
  time = base + 60000;
  await hold(product, sale, 5);
  await hold(product, sale, 7, true);
  expect(await bucket(sale)).toMatchObject({ available: 18, reserved: 5, sold: 7 });
  time = base + 120000;
  const results = await run(20, () => settle(sale));
  expect(
    results.filter((r) => z.object({ outcome: z.literal('settle') }).safeParse(r).success),
  ).toHaveLength(1);
  expect(await bucket(sale)).toMatchObject({ available: 0, reserved: 5, sold: 7 });
  expect(await general(product)).toMatchObject({ available: 88 });
  expect(await ledger().countDocuments({ kind: 'RETURN' })).toBe(2);
  await audit();
});
test('D: 20 competing cancellations restore 25 units once', async () => {
  const product = await fixture(),
    sale = await create(product, 25),
    key = randomUUID();
  const results = await Promise.all(Array.from({ length: 20 }, () => cancel(sale, key)));
  expect(results.every((r) => r.status === 200)).toBe(true);
  expect(results.filter((r) => r.get('Idempotency-Replayed') === 'true')).toHaveLength(19);
  expect(await ledger().countDocuments({ kind: 'RETURN' })).toBe(2);
  expect(await general(product)).toMatchObject({ available: 100 });
  expect(await bucket(sale)).toMatchObject({ available: 0 });
  expect((await read('/' + sale)).body).toMatchObject({
    data: { status: 'CANCELLED', returned: 25 },
  });
  expect(error(await cancel(sale).expect(409))).toBe('FLASH_SALE_CANCELLED');
  expect(error(await cancel(sale, key, 'Changed').expect(409))).toBe('IDEMPOTENCY_CONFLICT');
  await audit();
});
test('E: adjacent 70-unit allocations compete for 100 shared units', async () => {
  const product = await fixture();
  const results = await Promise.all([post(input(product, 70)), post(input(product, 70, 120, 180))]);
  expect(results.filter((r) => r.status === 201)).toHaveLength(1);
  expect(
    results.filter((r) => r.status === 409 && error(r) === 'FLASH_SALE_INSUFFICIENT_STOCK'),
  ).toHaveLength(1);
  expect(await general(product)).toMatchObject({ available: 30 });
  await audit();
});
test('F: credit failure after debit rolls back sale, receipt, stock and both movements', async () => {
  const product = await fixture(),
    key = randomUUID(),
    before = await general(product);
  // Both legs share this identifier. The test-only unique constraint rejects the second insert.
  const index = await ledger().createIndex({ transferId: 1 }, { unique: true, sparse: true });
  try {
    await post(input(product), key).expect(500);
    expect(await general(product)).toEqual(before);
    expect(await sales(db).countDocuments()).toBe(0);
    expect(await stock().countDocuments()).toBe(1);
    expect(await ledger().countDocuments()).toBe(1);
    await audit();
  } finally {
    await ledger().dropIndex(index);
  }
  const result = await post(input(product), key).expect(201);
  expect(result.get('Idempotency-Replayed')).toBe('false');
  expect(await general(product)).toMatchObject({ available: 70 });
  await audit();
});
test('G: activation wins cancellation at the exact start boundary, prior cancellations stay closed', async () => {
  const product = await fixture(),
    sale = await create(product);
  time = base + 60000;
  const [activated, rejected] = await Promise.all([settle(sale), cancel(sale)]);
  expect(activated.outcome).toBe('activate');
  expect(rejected.status).toBe(409);
  expect(error(rejected)).toBe('FLASH_SALE_CANNOT_CANCEL');
  expect(await general(product)).toMatchObject({ available: 70 });
  expect(await ledger().countDocuments({ kind: 'RETURN' })).toBe(0);
  const next = saleId(await post(input(product, 10, 120, 150)).expect(201));
  time = base + 119999;
  await cancel(next).expect(200);
  time++;
  expect((await settle(next)).outcome).toBe('skip');
  expect(await ledger().countDocuments({ kind: 'RETURN' })).toBe(2);
  await audit();
});
test('access controls precede all mutation and admin lookup checks', async () => {
  const product = await fixture(),
    body = input(product);
  await request(app).post(root).send(body).expect(401);
  await request(app).get(root).expect(401);
  await post(body, randomUUID(), customer).expect(403);
  await signed(request(app).get(root), customer).expect(403);
  await signed(request(app).post(root + '/' + id() + '/cancel'), customer).expect(403);
  const disabled = await login('disabled'),
    revoked = await login('revoked');
  await db
    .collection('users')
    .updateOne({ email: 'disabled@example.test' }, { $set: { status: 'DISABLED' } });
  await auth.logout(revoked.refreshToken);
  for (const token of [disabled.data.accessToken, revoked.data.accessToken])
    await post(body, randomUUID(), token).expect(401);
  expect(error(await signed(request(app).post(root)).send(body).expect(400))).toBe(
    'IDEMPOTENCY_KEY_REQUIRED',
  );
  await post(body, 'short').expect(400);
  expect(await sales(db).countDocuments()).toBe(0);
});

test('strict numeric, time, identifier and ownership validation leaves stock unchanged', async () => {
  const product = await fixture(),
    body = input(product);
  for (const patch of [
    { productId: 'bad' },
    { name: ' ' },
    { description: 'a'.repeat(1001) },
    { createdBy: adminId },
    { originalPriceMinor: 999 },
    { status: 'ACTIVE' },
    { startsAt: iso(0) },
    { startsAt: iso(-1) },
    { endsAt: iso(60) },
    { endsAt: iso(10) },
    { startsAt: '2030-02-29T00:00:00Z' },
    { startsAt: '2030-01-01T02:01:00+02:00' },
    { startsAt: '2030-01-01T00:01:00.1234Z' },
    { endsAt: iso(32 * 86400) },
    { startsAt: iso(181 * 86400), endsAt: iso(182 * 86400) },
  ])
    await post({ ...body, ...patch }).expect(400);
  for (const amount of [-1, 0, 1.5, 2147483648, Number.MAX_SAFE_INTEGER + 1, '10']) {
    await post({ ...body, salePriceMinor: amount }).expect(400);
    await post({ ...body, allocatedQuantity: amount }).expect(400);
  }
  for (const salePriceMinor of [1000, 1001])
    expect(error(await post({ ...body, salePriceMinor }).expect(400))).toBe(
      'FLASH_SALE_INVALID_PRICE',
    );
  await post(input(id())).expect(404);
  await post(input(product, 101)).expect(409);
  await products.transition(product, 'ARCHIVED', adminId);
  expect(error(await post(body).expect(409))).toBe('PRODUCT_ARCHIVED');
  expect(await sales(db).countDocuments()).toBe(0);
  await audit();
});
test('overlap includes intersections and containment, allows both adjacent sides, other products and cancelled slots', async () => {
  const product = await fixture(),
    otherProduct = await fixture();
  const original = await create(product, 10);
  for (const [start, end] of [
    [30, 90],
    [90, 150],
    [61, 119],
    [1, 140],
    [60, 120],
  ] as const)
    expect(error(await post(input(product, 1, start, end)).expect(409))).toBe('FLASH_SALE_OVERLAP');
  await post(input(product, 10, 1, 60)).expect(201);
  await post(input(product, 10, 120, 180)).expect(201);
  await post(input(otherProduct, 10)).expect(201);
  await cancel(original).expect(200);
  await post(input(product, 10)).expect(201);
  await audit(200);
});
test('actor and operation scoped replay survives activation, expiry, archive and price changes', async () => {
  const product = await fixture(),
    otherProduct = await fixture(),
    key = randomUUID(),
    body = input(product);
  const first = await post({ ...body, name: ' Weekend ' }, key).expect(201);
  expect(error(await post({ ...body, name: 'Other' }, key).expect(409))).toBe(
    'IDEMPOTENCY_CONFLICT',
  );
  expect(error(await post(input(otherProduct), key).expect(409))).toBe('IDEMPOTENCY_CONFLICT');
  const second = await post(input(otherProduct), key, other).expect(201);
  await cancel(saleId(second), key).expect(200);
  const sale = saleId(first);
  for (const instant of [60000, 120000]) {
    time = base + instant;
    const replay = await post(body, key).expect(201);
    expect(replay.body).toMatchObject({
      data: z.object({ data: z.unknown() }).parse(first.body).data,
    });
    expect(replay.get('Idempotency-Replayed')).toBe('true');
  }
  expect(error(await cancel(sale).expect(409))).toBe('FLASH_SALE_ALREADY_ENDED');
  await settle(sale);
  await products.update(product, { priceMinor: 500 }, adminId);
  await products.transition(product, 'ARCHIVED', adminId);
  expect((await post(body, key).expect(201)).body).toMatchObject({
    data: { status: 'SCHEDULED', available: 30, originalPriceMinor: 1000, salePriceMinor: 800 },
  });
  expect((await read('/' + sale)).body).toMatchObject({
    data: { status: 'ENDED', available: 0, originalPriceMinor: 1000, salePriceMinor: 800 },
  });
  await request(app)
    .get(pub + '/' + sale)
    .expect(404);
  await audit(200);
});
test('concurrent key reuse on different products rolls back the losing sale', async () => {
  const left = await fixture(),
    right = await fixture(),
    key = randomUUID();
  const responses = await Promise.all([post(input(left), key), post(input(right), key)]);
  expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
  expect(
    responses.filter((r) => r.status === 409 && error(r) === 'IDEMPOTENCY_CONFLICT'),
  ).toHaveLength(1);
  expect(await sales(db).countDocuments()).toBe(1);
  expect(await ledger().countDocuments({ kind: 'ALLOCATE' })).toBe(2);
  await audit(200);
});
test('live public visibility uses exact boundaries without a scanner and a fresh scan settles missed activation', async () => {
  const product = await fixture(),
    sale = await create(product);
  const detail = () => request(app).get(pub + '/' + sale);
  for (const [ms, status, available] of [
    [59999, 'SCHEDULED', false],
    [60000, 'ACTIVE', true],
    [119999, 'ACTIVE', true],
    [120000, 'ENDED', false],
  ] as const) {
    time = base + ms;
    const response = await detail().expect(200);
    expect(response.body).toMatchObject({
      data: {
        status,
        available,
        productName: 'Phone',
        images: [],
        discountPercent: 20,
        currency: 'INR',
      },
    });
    expect(response.text).not.toMatch(
      /createdBy|inventoryId|returned|cancelKey|createKey|reserved|allocation|sold|activatedAt|finalizedAt/,
    );
  }
  expect((await read('/' + sale)).body).toMatchObject({
    data: { settlement: 'PENDING', available: 30 },
  });
  expect(await lifecycle(db, clock)(true)).toMatchObject({ settle: 1, failed: 0 });
  expect(await general(product)).toMatchObject({ available: 70 });
  expect(await lifecycle(db, clock)()).toMatchObject({ settle: 1, failed: 0 });
  expect(await lifecycle(db, clock)()).toMatchObject({ settle: 0, failed: 0 });
  expect(await general(product)).toMatchObject({ available: 100 });
  await audit();
});
test('public and admin filters are bounded, stable, and exclude cancelled public sales', async () => {
  const p = await fixture(),
    q = await fixture();
  const a = await create(p),
    b = await create(q);
  const first = await request(app)
    .get(pub + '?limit=1&status=SCHEDULED')
    .expect(200);
  const second = await request(app)
    .get(pub + '?limit=1&page=2')
    .expect(200);
  expect(first.body).toMatchObject({ data: [{ id: a }], meta: { hasNext: true } });
  expect(second.body).toMatchObject({ data: [{ id: b }], meta: { hasNext: false } });
  await cancel(a, 'valid-key-000001', ' ').expect(400);
  await cancel(a).expect(200);
  await request(app)
    .get(pub + '/' + a)
    .expect(404);
  expect((await request(app).get(pub + '?productId=' + p)).body).toMatchObject({ data: [] });
  expect((await read('?status=CANCELLED&from=' + iso(60) + '&to=' + iso(60))).body).toMatchObject({
    data: [{ id: a, cancelledBy: adminId, reason: 'Postponed' }],
  });
  for (const query of [
    '?limit=101',
    '?page=0',
    '?status=CANCELLED',
    '?status[$ne]=ACTIVE',
    '?status=ACTIVE&status=ENDED',
    '?productId=invalid',
  ])
    await request(app)
      .get(pub + query)
      .expect(400);
  await read('?from=' + iso(90) + '&to=' + iso(60)).expect(400);
  await read('?sortBy=price').expect(400);
  await read('/' + id()).expect(404);
  time = base + 60000;
  expect(await lifecycle(db, clock)()).toMatchObject({ activate: 1 });
  expect(await lifecycle(db, clock)()).toMatchObject({ activate: 0 });
  expect((await request(app).get(pub + '?status=ACTIVE')).body).toMatchObject({
    data: [{ id: b, available: true }],
  });
  await hold(q, b, 30);
  expect((await request(app).get(pub + '/' + b)).body).toMatchObject({
    data: { status: 'ACTIVE', available: false },
  });
  await audit(200);
});
test('legacy API maps allocation and price and keeps server status', async () => {
  const productId = await fixture();
  const result = await signed(request(app).post('/api/v1/sales'))
    .set('Idempotency-Key', randomUUID())
    .send({ productId, allocation: 5, priceMinor: 700, startsAt: iso(60), endsAt: iso(120) })
    .expect(201);
  const sale = saleId(result);
  expect(result.body).toMatchObject({
    data: { state: 'SCHEDULED', available: 5, allocation: 5, priceMinor: 700 },
  });
  await request(app)
    .get('/api/v1/sales/' + sale)
    .expect(200);
  time = base + 60000;
  expect((await request(app).get('/api/v1/sales?state=ACTIVE')).body).toMatchObject({
    data: [{ id: sale, state: 'ACTIVE' }],
  });
});
test('product guard blocks scheduled and active price changes and pending archive, permits metadata edits', async () => {
  const p = await fixture(),
    sale = await create(p);
  for (const instant of [0, 60000]) {
    time = base + instant;
    await expect(products.update(p, { priceMinor: 700 }, adminId)).rejects.toMatchObject({
      code: 'PRODUCT_IN_USE',
    });
    await expect(products.transition(p, 'ARCHIVED', adminId)).rejects.toMatchObject({
      code: 'PRODUCT_IN_USE',
    });
  }
  await products.update(p, { name: 'Phone II' }, adminId);
  time = base + 120000;
  await expect(products.transition(p, 'ARCHIVED', adminId)).rejects.toMatchObject({
    code: 'FLASH_SALE_SETTLEMENT_PENDING',
  });
  await settle(sale);
  await products.transition(p, 'ARCHIVED', adminId);
  await audit();
});
test('simultaneous archive and price updates serialize against allocations', async () => {
  for (const archive of [true, false]) {
    const product = await fixture();
    const change = signed(
      archive
        ? request(app).delete('/api/v1/admin/products/' + product)
        : request(app)
            .patch('/api/v1/admin/products/' + product)
            .send({ priceMinor: 500 }),
    );
    const [sale, edit] = await Promise.all([post(input(product)), change]);
    if (sale.status === 201) expect(edit.status).toBe(409);
    else {
      expect(sale.status).toBe(archive ? 409 : 400);
      expect(edit.status).toBe(200);
    }
  }
  await audit(200);
});
test('zero available settlement, late release and confirmation preserve exact held inventory after archival', async () => {
  const product = await fixture(),
    sale = await create(product);
  time = base + 60000;
  const release = await hold(product, sale, 10),
    confirm = await hold(product, sale, 20);
  time = base + 120000;
  await settle(sale);
  expect(await ledger().countDocuments({ kind: 'RETURN' })).toBe(0);
  await products.transition(product, 'ARCHIVED', adminId);
  await db.transaction(async (session) => {
    await applyReservation(db, session, 'EXPIRE', release);
    await applyReservation(db, session, 'CONFIRM', confirm);
  });
  expect((await read('/' + sale)).body).toMatchObject({
    data: { settlement: 'PENDING', reserved: 0, available: 10, sold: 20 },
  });
  await run(4, () => settle(sale));
  expect(await general(product)).toMatchObject({ available: 80 });
  expect(await bucket(sale)).toMatchObject({ available: 0, reserved: 0, sold: 20 });
  expect(await ledger().countDocuments({ kind: 'RETURN' })).toBe(2);
  await audit();
});
test('integrity audit catches a missing transfer leg and sale bucket without attempting repair', async () => {
  const product = await fixture(),
    sale = await create(product);
  await ledger().deleteOne({ kind: 'ALLOCATE', saleId: null });
  expect((await reconcileInventory(db)).counts).toMatchObject({
    TRANSFER_PAIR: 1,
    REVISION_MISMATCH: 1,
  });
  await stock().deleteOne({ saleId: new Types.ObjectId(sale) });
  expect((await reconcileInventory(db)).counts).toMatchObject({
    MISSING_SALE_BUCKET: 1,
    ORPHAN_MOVEMENT: 1,
  });
  expect(await bucket(sale)).toBeNull();
});
test('CLI dry runs, production refusal, stable demo slots, and lifecycle recovery are isolated', async () => {
  const script = (mode: string, operation: string, ...args: string[]) =>
    spawnSync(
      process.execPath,
      ['--import', 'tsx', 'src/scripts/flash-sales.ts', operation, ...args],
      {
        env: {
          ...process.env,
          ...testEnv,
          NODE_ENV: mode,
          MONGODB_URI: uri,
          ADMIN_EMAIL: 'admin@example.test',
        },
        encoding: 'utf8',
        timeout: 30000,
      },
    );
  const seed = (...args: string[]) => script('development', 'seed', ...args);
  const unrelated = await fixture();
  const { id: product } = await products.create(
    newProduct.parse({ sku: 'DEMO-S24', name: 'Samsung', priceMinor: 1000 }),
    adminId,
    true,
  );
  await adjustStock(db, { productId: product, units: 10, reason: 'Demo' }, adminId, randomUUID());
  expect(script('production', 'seed').status).toBe(1);
  expect(seed('--dry-run', '--short').stdout).toContain('"eligible":1');
  expect(await sales(db).countDocuments()).toBe(0);
  expect(seed('--short').stdout).toContain('"inserted":1');
  expect(seed('--short').stdout).toContain('"inserted":0');
  expect(await general(product)).toMatchObject({ available: 8 });
  expect(await general(unrelated)).toMatchObject({ available: 100 });
  const sale = await sales(db).findOne({});
  if (!sale) throw Error('Fixture missing');
  expect(+sale.endsAt - +sale.startsAt).toBe(60000);
  const past = Date.now() - 180000;
  await sales(db).updateOne(
    { _id: sale._id },
    {
      $set: {
        createdAt: new Date(past),
        startsAt: new Date(past + 30000),
        endsAt: new Date(past + 90000),
      },
    },
  );
  expect(await reconcileInventory(db)).toMatchObject({ pendingSettlement: 1, discrepancies: 0 });
  expect(script('development', 'reconcile', '--dry-run').stdout).toContain('"settle":1');
  expect(await general(product)).toMatchObject({ available: 8 });
  expect(script('development', 'reconcile').stdout).toContain('"settle":1');
  expect(await general(product)).toMatchObject({ available: 10 });
  expect(seed('--short').stdout).toContain('"inserted":0');
  await audit(110);
});
