import { ConfigurationError, parseConfig } from '../../src/config/env';
import { config, testEnv } from '../helpers/config';

test('parses numeric ports, allowed origins and explicit environment', () => {
  expect(config.PORT).toBe(3000);
  expect(config.CORS_ORIGINS).toEqual(['http://localhost:5173', 'https://example.test']);
  expect(parseConfig({ ...testEnv, CORS_ORIGINS: '' }).CORS_ORIGINS).toEqual([]);
});

test.each([
  ['NODE_ENV', 'staging'],
  ['PORT', '0'],
  ['PORT', '65536'],
  ['PORT', '42e1'],
  ['PORT', '3000abc'],
  ['API_VERSION', '/v1'],
  ['MONGODB_URI', 'mongodb://localhost'],
  ['MONGODB_URI', 'https://example.test/db'],
  ['REDIS_URL', 'invalid'],
  ['REDIS_URL', 'redis:///0'],
  ['LOG_LEVEL', 'verbose'],
  ['CORS_ORIGINS', '*'],
  ['CORS_ORIGINS', 'https://user:secret@example.test'],
  ['CORS_ORIGINS', 'https://example.test/path'],
])('rejects invalid %s configuration', (key, value) => {
  expect(() => parseConfig({ ...testEnv, [key]: value })).toThrow(key);
});

test('reports missing settings and never prints credential values', () => {
  expect(() => parseConfig({})).toThrow(ConfigurationError);
  const invalid = () =>
    parseConfig({ ...testEnv, MONGODB_URI: 'wrong://user:secret@example.test/db' });
  expect(invalid).toThrow('MONGODB_URI');
  expect(invalid).not.toThrow(/secret/);
});
