import type { RedisOptions } from 'ioredis';

// HTTP callers fail fast. Future blocking queue consumers need separate clients.
export const redisOptions: RedisOptions = {
  lazyConnect: true,
  enableOfflineQueue: false,
  connectTimeout: 1500,
  commandTimeout: 1000,
  maxRetriesPerRequest: 1,
  retryStrategy: (attempt) => (attempt <= 4 ? Math.min(250 * 2 ** (attempt - 1), 2000) : null),
};
