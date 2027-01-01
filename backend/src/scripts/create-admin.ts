import { AppError } from '../common/errors/app-error';
import { parseConfig } from '../config/env';
import { connectDatabase } from '../infrastructure/database/mongodb';
import { createLogger } from '../infrastructure/logger/logger';
import { registration } from '../modules/auth/auth.validation';
import { createUsers } from '../modules/users/user.service';

const logger = createLogger({ NODE_ENV: 'production', LOG_LEVEL: 'info' });

async function main() {
  const env = process.env;
  const config = parseConfig(env);
  const input = registration.parse({
    name: env.ADMIN_NAME,
    email: env.ADMIN_EMAIL,
    password: env.ADMIN_PASSWORD,
  });
  const db = await connectDatabase(config.MONGODB_URI, logger);
  try {
    const users = await createUsers(db);
    await users.create(input, 'ADMIN');
    logger.info('Administrator created');
  } finally {
    await db.destroy();
  }
}

void main().catch((error: unknown) => {
  logger.error(
    error instanceof AppError && error.code === 'EMAIL_TAKEN'
      ? 'Account already exists. No changes made.'
      : 'Administrator creation failed. Check configuration, credentials and database availability.',
  );
  process.exitCode = 1;
});
