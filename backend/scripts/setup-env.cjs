const { randomBytes } = require('node:crypto');
const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const { parseEnv } = require('node:util');

const example = readFileSync('.env.example', 'utf8');
const previous = existsSync('.env') ? readFileSync('.env', 'utf8') : '';
const current = parseEnv(previous);
let output = previous || example;
if (previous) {
  for (const [key, value] of Object.entries(parseEnv(example))) {
    if (!Object.hasOwn(current, key)) output += `\n${key}=${value}\n`;
  }
}
if (!current.JWT_ACCESS_SECRET) {
  output = output.replace(
    /^JWT_ACCESS_SECRET=[ \t]*$/m,
    () => `JWT_ACCESS_SECRET=${randomBytes(32).toString('base64url')}`,
  );
}
if (!parseEnv(output).JWT_ACCESS_SECRET)
  throw new Error('Check the JWT_ACCESS_SECRET assignment in .env');
if (output !== previous) writeFileSync('.env', output, { mode: 0o600 });
