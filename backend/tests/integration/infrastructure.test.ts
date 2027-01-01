import { randomUUID } from 'node:crypto';
import type { Connection } from 'mongoose';
import request from 'supertest';
import { createApp } from '../../src/app';
import { connectDatabase, hasWritablePrimary } from '../../src/infrastructure/database/mongodb';
import { createLogger } from '../../src/infrastructure/logger/logger';
import { createRedisClient } from '../../src/infrastructure/redis/client';
import { config } from '../helpers/config';

jest.setTimeout(30000);

const logger = createLogger(config);
let connection: Connection;

beforeAll(async () => {
  connection = await connectDatabase(config.MONGODB_URI, logger);
  if (connection.name !== 'quickkart_test') throw new Error('Refusing non-test database');
});

afterAll(async () => {
  await connection?.destroy();
});

test('MongoDB reports the elected rs0 primary and Redis responds to PING', async () => {
  const hello = await connection.db?.admin().command({ hello: 1 });
  expect(hello).toMatchObject({ setName: 'rs0', isWritablePrimary: true });
  const redis = createRedisClient(config.REDIS_URL, logger);
  try {
    await redis.connect();
    const app = createApp(config, logger, {
      mongodb: () => hasWritablePrimary(connection),
      redis: redis.probe,
      isStopping: () => false,
    });
    await request(app).get('/health').expect(200);
    const response = await request(app).get('/health/ready').expect(200);
    expect(response.body).toMatchObject({ data: { status: 'ready' } });
  } finally {
    await redis.close();
  }
});

test.each(['commit', 'rollback'])(
  'real transaction %s is visible correctly outside the session',
  async (operation) => {
    const db = connection.db;
    if (!db || db.databaseName !== 'quickkart_test') throw new Error('Refusing non-test database');
    const collection = await db.createCollection(`txn_${randomUUID()}`);
    try {
      const session = await connection.startSession();
      try {
        session.startTransaction({ writeConcern: { w: 'majority' } });
        const intentional = new Error('Abort test transaction');
        try {
          await collection.insertOne({ operation }, { session });
          expect(await collection.countDocuments({}, { session })).toBe(1);
          expect(await collection.countDocuments({})).toBe(0);
          if (operation === 'rollback') throw intentional;
          await session.commitTransaction();
        } catch (error) {
          if (session.inTransaction()) await session.abortTransaction();
          if (error !== intentional) throw error;
        }
        expect(await collection.countDocuments({ operation })).toBe(operation === 'commit' ? 1 : 0);
      } finally {
        await session.endSession();
      }
    } finally {
      await collection.drop();
    }
  },
);
