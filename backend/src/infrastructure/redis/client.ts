import { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { redisOptions } from '../../config/redis';

export function createRedisClient(url: string, logger: Logger) {
  const redis = new Redis(url, redisOptions);
  let retryAfter = 0;

  redis.on('ready', () => logger.info('Redis ready'));
  redis.on('error', () => logger.warn('Redis connection error'));
  redis.on('close', () => logger.info('Redis connection closed'));
  redis.on('reconnecting', (delayMs: number) => logger.warn({ delayMs }, 'Redis reconnecting'));
  redis.on('end', () => {
    retryAfter = Date.now() + 30000;
    logger.info('Redis connection ended');
  });

  function connect() {
    return redis.connect().catch(() => logger.warn('Redis unavailable, running in degraded mode'));
  }

  async function probe() {
    // After the bounded reconnect burst, allow a later readiness check to recover the client.
    if (redis.status === 'end' && Date.now() >= retryAfter) void connect();
    return redis.status === 'ready' && (await redis.ping()) === 'PONG';
  }

  async function close() {
    try {
      if (redis.status === 'ready') await redis.quit();
    } finally {
      redis.disconnect();
    }
  }

  return { connect, probe, close, client: redis };
}
