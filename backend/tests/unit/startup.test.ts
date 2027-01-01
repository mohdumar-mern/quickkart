import { spawnSync } from 'node:child_process';
import { testEnv } from '../helpers/config';

test('invalid configuration terminates before starting the server, without disclosing credentials', () => {
  const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    env: { ...process.env, ...testEnv, REDIS_URL: 'https://user:private-value@localhost' },
    encoding: 'utf8',
    timeout: 10000,
  });
  expect(child.status).toBe(1);
  expect(child.stdout).toContain('REDIS_URL');
  expect(child.stdout + child.stderr).not.toMatch(/private-value|API listening|MongoDB connected/);
}, 15000);
