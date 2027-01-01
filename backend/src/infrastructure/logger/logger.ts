import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import pino, { type DestinationStream, type Logger } from 'pino';
import pinoHttp from 'pino-http';
import type { Config } from '../../config/env';

const sensitive = [
  'authorization',
  'cookie',
  'password',
  'accessToken',
  'refreshToken',
  'passwordHash',
  'digest',
  'tokenDigest',
  'JWT_ACCESS_SECRET',
  'ADMIN_PASSWORD',
  'Authorization',
  'Cookie',
  'MONGODB_URI',
  'REDIS_URL',
  'mongodbUri',
  'redisUrl',
];

export function createLogger(
  config: Pick<Config, 'NODE_ENV' | 'LOG_LEVEL'>,
  stream?: DestinationStream,
) {
  return pino(
    {
      level: config.LOG_LEVEL,
      redact: {
        paths: [
          ...sensitive.flatMap((key) => [key, `*.${key}`]),
          'req.headers.authorization',
          '["set-cookie"]',
          'headers["set-cookie"]',
          'req.headers.cookie',
          'res.headers["set-cookie"]',
        ],
        remove: true,
      },
      transport:
        config.NODE_ENV === 'development' && process.stdout.isTTY && !stream
          ? { target: 'pino-pretty', options: { colorize: true } }
          : undefined,
    },
    stream,
  );
}

export function httpLogger(logger: Logger) {
  return pinoHttp({
    logger,
    genReqId: (_req, res) => {
      const id = randomUUID();
      res.setHeader('X-Request-Id', id);
      return id;
    },
    wrapSerializers: false,
    serializers: {
      req: (req: IncomingMessage) => ({
        requestId: req.id,
        method: req.method,
        path: req.url?.split('?')[0],
      }),
      res: (res: ServerResponse) => ({ status: res.statusCode }),
      err: () => ({ code: 'HTTP_FAILURE' }),
    },
    customLogLevel: (_req, res, error) => {
      if (error || res.statusCode >= 500) return 'error';
      return res.statusCode >= 400 ? 'warn' : 'info';
    },
  });
}
