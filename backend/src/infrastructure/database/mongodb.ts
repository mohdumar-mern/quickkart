import { setTimeout as delay } from 'node:timers/promises';
import mongoose, { type Connection } from 'mongoose';
import type { Logger } from 'pino';
import { databaseOptions } from '../../config/database';

export async function hasWritablePrimary(connection: Connection): Promise<boolean> {
  if (connection.readyState !== mongoose.ConnectionStates.connected || !connection.db) return false;
  const hello = await connection.db.admin().command({ hello: 1 }, { timeoutMS: 1200 });
  return typeof hello.setName === 'string' && hello.isWritablePrimary === true;
}

export async function connectDatabase(uri: string, logger: Logger, signal?: AbortSignal) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    signal?.throwIfAborted();
    const db = mongoose.createConnection();
    db.on('connected', () => logger.info('MongoDB connected'));
    db.on('disconnected', () => logger.warn('MongoDB disconnected'));
    db.on('error', () => logger.error('MongoDB connection error'));
    try {
      await db.openUri(uri, databaseOptions);
      if (await hasWritablePrimary(db)) {
        logger.info('MongoDB writable replica-set primary verified');
        return db;
      }
      logger.warn('MongoDB requires a replica set with a writable primary');
    } catch (error) {
      const kind = error instanceof Error ? error.name : 'UnknownError';
      logger.warn({ attempt, kind }, 'MongoDB connection or primary check failed');
    }
    await db.destroy();
    if (attempt < 3) await delay(500 * attempt, undefined, { signal });
  }
  throw new Error('MongoDB replica set has no reachable writable primary');
}
