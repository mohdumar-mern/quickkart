import { parseConfig } from '../../src/config/env';

// Never inherit a developer's application URI or credentials in the test runner.
export const testEnv = {
  NODE_ENV: 'test',
  PORT: '3000',
  API_VERSION: 'v1',
  MONGODB_URI: 'mongodb://127.0.0.1:27019/quickkart_test?replicaSet=rs0&directConnection=true',
  REDIS_URL: 'redis://127.0.0.1:6381',
  LOG_LEVEL: 'info',
  CORS_ORIGINS: 'http://localhost:5173, https://example.test',
};
export const config = parseConfig(testEnv);
