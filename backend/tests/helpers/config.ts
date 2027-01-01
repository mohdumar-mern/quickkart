import { randomBytes } from 'node:crypto';
import { parseConfig } from '../../src/config/env';

// Never inherit a developer's application URI or credentials in the test runner.
export const testEnv = {
  NODE_ENV: 'test',
  JWT_ACCESS_SECRET: randomBytes(32).toString('base64url'),
  JWT_ACCESS_EXPIRES_IN: '900',
  JWT_ISSUER: 'quickkart-test',
  JWT_AUDIENCE: 'quickkart-test-api',
  REFRESH_TOKEN_EXPIRES_IN: '604800',
  REFRESH_COOKIE_NAME: 'refresh',
  AUTH_REGISTER_LIMIT: '1000',
  AUTH_LOGIN_LIMIT: '1000',
  AUTH_REFRESH_LIMIT: '1000',
  PORT: '3000',
  API_VERSION: 'v1',
  MONGODB_URI: 'mongodb://127.0.0.1:27019/quickkart_test?replicaSet=rs0&directConnection=true',
  REDIS_URL: 'redis://127.0.0.1:6381',
  LOG_LEVEL: 'info',
  CORS_ORIGINS: 'http://localhost:5173, https://example.test',
};
export const config = parseConfig(testEnv);
