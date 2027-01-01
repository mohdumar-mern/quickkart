import { randomBytes } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { readResetInput } from '../../src/scripts/reset-admin-password';

class Terminal extends PassThrough {
  isTTY = true;
  isRaw = false;
  setRawMode(enabled: boolean) {
    this.isRaw = enabled;
    return this;
  }
}

const email = 'operator@example.test';
const password = '  ' + randomBytes(20).toString('hex') + '🔑  ';

function prompt() {
  const input = new Terminal();
  const output = new Terminal();
  let printed = '';
  output.setEncoding('utf8');
  output.on('data', (chunk: string) => {
    printed += chunk;
  });
  const result = readResetInput(input, output);
  async function type(value: string) {
    input.write(value);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return { input, result, type, printed: () => printed };
}

test('interactive reset hides the email, password and confirmation and restores terminal mode', async () => {
  const t = prompt();
  expect(t.input.isRaw).toBe(true);
  await t.type('  ' + email.toUpperCase() + '  \r');
  await t.type(password + 'x\x7f\r');
  await t.type(password + '\r');
  await expect(t.result).resolves.toEqual({ email, password });
  expect(t.printed()).toBe(
    'Administrator email (hidden): \nNew password (hidden): \nConfirm new password (hidden): \n',
  );
  expect(t.input.isRaw).toBe(false);
});

test.each([
  [['invalid\r'], 'Invalid email'],
  [[email + '\r', 'short\r'], '12 to 128'],
  [[email + '\r', password + '\r', password.trim() + '\r'], 'do not match'],
  [[email + '\r', '\x03'], 'aborted'],
  [['\x04'], 'aborted'],
] as const)(
  'invalid or interrupted input closes the terminal safely %#',
  async (lines, message) => {
    const t = prompt();
    const rejected = expect(t.result).rejects.toThrow(message);
    for (const line of lines) await t.type(line);
    await rejected;
    expect(t.input.isRaw).toBe(false);
    expect(t.printed()).not.toContain(email);
    expect(t.printed()).not.toContain(password.trim());
  },
);

test('refuses redirected streams and terminals without masking support', async () => {
  await expect(readResetInput(new PassThrough(), new Terminal())).rejects.toThrow(
    'interactive terminal',
  );
  await expect(readResetInput(new Terminal(), new PassThrough())).rejects.toThrow(
    'interactive terminal',
  );
  await expect(
    readResetInput(Object.assign(new PassThrough(), { isTTY: true }), new Terminal()),
  ).rejects.toThrow('Unable to hide');
});
