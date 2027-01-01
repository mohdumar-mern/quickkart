import type { RequestHandler } from 'express';
import type { Redis } from 'ioredis';
import { RateLimiterMemory, RateLimiterRedis, RateLimiterRes } from 'rate-limiter-flexible';
import { AppError } from '../errors/app-error';

export function rateLimit(redis: Redis, keyPrefix: string, points: number): RequestHandler {
  const options = { points, duration: 60, keyPrefix };
  const local = new RateLimiterMemory(options);
  const shared = new RateLimiterRedis({
    ...options,
    storeClient: redis,
    rejectIfRedisNotReady: true,
  });

  return async (req, res, next) => {
    const ip = req.ip ?? 'unknown';
    try {
      try {
        await shared.consume(ip);
      } catch (error) {
        if (error instanceof RateLimiterRes) throw error;
        req.log.warn('Shared rate limiter unavailable, using local limits');
        await local.consume(ip);
      }
    } catch (error) {
      if (!(error instanceof RateLimiterRes)) throw error;
      res.setHeader('Retry-After', Math.max(1, Math.ceil(error.msBeforeNext / 1000)));
      throw new AppError(429, 'RATE_LIMITED', 'Too many requests. Try again later.');
    }
    next();
  };
}
