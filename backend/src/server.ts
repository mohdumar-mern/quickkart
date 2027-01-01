import { createServer, type Server } from 'node:http';
import type { Connection } from 'mongoose';
import { createApp } from './app';
import { ConfigurationError, parseConfig, type Config } from './config/env';
import { connectDatabase, hasWritablePrimary } from './infrastructure/database/mongodb';
import { createLogger } from './infrastructure/logger/logger';
import { createRedisClient } from './infrastructure/redis/client';
import { createAuth } from './modules/auth/auth.service';
import { authRoutes } from './modules/auth/auth.routes';
import { initializeSales } from './modules/flash-sales/flash-sale.model';
import { runLifecycle } from './modules/flash-sales/flash-sale.lifecycle';
import { saleRoutes } from './modules/flash-sales/flash-sale.routes';
import { inventoryRoutes } from './modules/inventory/inventory.routes';
import { productRoutes } from './modules/products/product.routes';
import { createProducts } from './modules/products/product.service';

function drain(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(() => server.closeAllConnections(), 8000);
    server.close((error) => {
      clearTimeout(deadline);
      if (error) reject(error);
      else resolve();
    });
  });
}

function run(config: Config) {
  const logger = createLogger(config);
  const redis = createRedisClient(config.REDIS_URL, logger);
  const controller = new AbortController();
  const { signal } = controller;
  let database: Connection | undefined;
  let server: Server | undefined;
  let lifecycle: Promise<void> | undefined;

  async function start() {
    logger.info('Starting API');
    database = await connectDatabase(config.MONGODB_URI, logger, signal);
    if (signal.aborted) return;
    const db = database;
    const auth = await createAuth(config, db);
    if (signal.aborted) return;
    logger.info('Authentication indexes initialized');
    const products = await createProducts(db);
    if (signal.aborted) return;
    await initializeSales(db);
    if (signal.aborted) return;
    logger.info('Product, inventory and flash sale indexes initialized');
    lifecycle = runLifecycle(db, logger, signal);
    void redis.connect();
    const app = createApp(
      config,
      logger,
      {
        mongodb: () => hasWritablePrimary(db),
        redis: redis.probe,
        isStopping: () => signal.aborted,
      },
      authRoutes(config, auth, redis.client),
      productRoutes(auth, products),
      inventoryRoutes(auth, db),
      saleRoutes(auth, db),
    );
    server = createServer(app);
    server.on('error', () => stop('HTTP server error', 1));
    server.listen(config.PORT, () => logger.info({ port: config.PORT }, 'API listening'));
  }

  async function shutdown() {
    const deadline = setTimeout(() => {
      logger.fatal('Forced shutdown after 15 seconds');
      process.exit(1);
    }, 15000);
    deadline.unref();

    // A signal may arrive during the initial connection attempt.
    await startup;
    if (server?.listening) {
      await drain(server).catch(() => {
        process.exitCode = 1;
        logger.error('HTTP shutdown failed');
      });
    }
    await lifecycle;
    const results = await Promise.allSettled([database?.destroy(), redis.close()]);
    if (results.some((result) => result.status === 'rejected')) {
      process.exitCode = 1;
      logger.error('Failed to close a dependency');
    }
    logger.info({ exitCode: process.exitCode }, 'Shutdown complete');
    logger.flush();
  }

  function stop(reason: string, exitCode: number) {
    if (exitCode === 1) process.exitCode = 1;
    if (signal.aborted) return;
    controller.abort();
    process.exitCode = exitCode;
    if (exitCode) logger.fatal({ reason }, 'Fatal API failure');
    logger.info({ reason }, 'Shutting down');
    void shutdown().catch(() => {
      logger.fatal('Shutdown failed');
      process.exitCode = 1;
    });
  }

  process.on('SIGINT', () => stop('SIGINT', 0));
  process.on('SIGTERM', () => stop('SIGTERM', 0));
  process.on('unhandledRejection', () => stop('Unhandled rejection', 1));
  process.on('uncaughtException', () => stop('Uncaught exception', 1));

  const startup = start().catch(() => {
    if (!signal.aborted) stop('Startup failed', 1);
  });
}

try {
  run(parseConfig(process.env));
} catch (error) {
  const logger = createLogger({ NODE_ENV: 'production', LOG_LEVEL: 'error' });
  logger.fatal(error instanceof ConfigurationError ? error.message : 'API initialization failed');
  process.exitCode = 1;
}
