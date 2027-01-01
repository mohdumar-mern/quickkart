import { createInterface } from 'node:readline/promises';
import type { Readable, Writable } from 'node:stream';
import { AppError } from '../common/errors/app-error';
import { parseConfig } from '../config/env';
import { connectDatabase } from '../infrastructure/database/mongodb';
import { createLogger } from '../infrastructure/logger/logger';
import { credentials } from '../modules/auth/auth.validation';
import { resetAdminPassword } from '../modules/auth/session.service';

class InputError extends Error {}

export async function readResetInput(
  input: Readable & { isTTY?: boolean; isRaw?: boolean },
  output: Writable & { isTTY?: boolean },
): Promise<{ email: string; password: string }> {
  if (!input.isTTY || !output.isTTY)
    throw new InputError('Use an interactive terminal without redirection.');
  // Raw terminal editing without an output stream keeps even pasted text and redraws hidden.
  const reader = createInterface({ input, terminal: true, historySize: 0 });
  const controller = new AbortController();
  const cancel = () => controller.abort();
  reader.on('SIGINT', cancel);
  reader.on('close', cancel);
  reader.on('error', cancel);
  async function ask(label: string) {
    output.write(label + ' (hidden): ');
    const answer = await reader.question('', { signal: controller.signal });
    output.write('\n');
    return answer;
  }
  try {
    if (!input.isRaw) throw new InputError('Unable to hide terminal input.');
    const email = credentials.shape.email.safeParse(await ask('Administrator email'));
    if (!email.success) throw new InputError('Invalid email address.');
    const password = credentials.shape.password.safeParse(await ask('New password'));
    if (!password.success) throw new InputError('Use 12 to 128 Unicode characters.');
    if (password.data !== (await ask('Confirm new password')))
      throw new InputError('Passwords do not match.');
    return { email: email.data, password: password.data };
  } finally {
    reader.close();
  }
}

async function main(): Promise<void> {
  if (process.argv.length !== 2)
    throw new InputError('Run without arguments. Enter credentials only at the prompts.');
  const config = parseConfig(process.env);
  const input = await readResetInput(process.stdin, process.stdout);
  const logger = createLogger({ NODE_ENV: 'production', LOG_LEVEL: 'error' });
  const db = await connectDatabase(config.MONGODB_URI, logger);
  try {
    await resetAdminPassword(db, input);
    process.stdout.write('Administrator password reset. Existing sessions revoked.\n');
  } finally {
    await db.destroy();
  }
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    let message =
      'Password reset could not be confirmed. Check configuration and database availability.';
    if (error instanceof InputError) message = error.message;
    else if (error instanceof Error && error.name === 'AbortError') message = 'Reset cancelled.';
    else if (error instanceof AppError && error.code === 'NOT_FOUND')
      message = 'No matching administrator. No changes made.';
    process.stderr.write('\n' + message + '\n');
    process.exitCode = 1;
  });
}
