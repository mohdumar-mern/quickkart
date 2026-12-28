import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import type { Logger } from 'pino';
import { errorHandler, notFound } from './common/middleware/error-handler';
import type { Config } from './config/env';
import { httpLogger } from './infrastructure/logger/logger';
import type { HealthChecks } from './modules/health/health';
import { createRoutes } from './routes';

export function createApp(config: Config, logger: Logger, checks: HealthChecks) {
  const app = express();
  app.disable('x-powered-by');
  app.disable('etag');
  app.use(httpLogger(logger));
  app.use(helmet());
  app.use(cors({ origin: config.CORS_ORIGINS, exposedHeaders: ['X-Request-Id'] }));
  app.use(express.json({ limit: '64kb' }));
  app.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use(createRoutes(config.API_VERSION, checks));
  app.use(notFound);
  app.use(errorHandler);
  return app;
}
