import { setTimeout as delay } from 'node:timers/promises';
import { mongo, type ClientSession, type Connection } from 'mongoose';
import { AppError } from '../../common/errors/app-error';

function labeled(error: unknown, label: string) {
  return error instanceof mongo.MongoError && error.hasErrorLabel(label);
}

// The core API keeps commit retries on the original transaction. Only labeled
// transient failures may re-enter work, with fresh reads and a fresh clock.
export async function transaction<T>(
  db: Connection,
  work: (session: ClientSession, retryCount: number) => Promise<T>,
  recover: () => Promise<T | null>,
): Promise<T> {
  const session = await db.startSession();
  const deadline = performance.now() + 15000;
  try {
    for (let attempt = 0; ; attempt++) {
      session.startTransaction({
        readConcern: { level: 'snapshot' },
        writeConcern: { w: 'majority' },
        readPreference: 'primary',
        maxCommitTimeMS: 3000,
      });
      try {
        const result = await work(session, attempt);
        for (let commit = 0; ; commit++) {
          try {
            await session.commitTransaction();
            return result;
          } catch (error) {
            if (!labeled(error, 'UnknownTransactionCommitResult')) throw error;
            if (commit >= 2 || performance.now() >= deadline) {
              const resolved = await recover().catch(() => null);
              if (resolved !== null) return resolved;
              throw new AppError(
                503,
                'OUTCOME_UNKNOWN',
                'Commit could not be confirmed. Check the original operation.',
              );
            }
          }
        }
      } catch (error) {
        if (session.inTransaction()) await session.abortTransaction();
        if (!labeled(error, 'TransientTransactionError')) throw error;
        if (attempt >= 60 || performance.now() >= deadline) {
          const resolved = await recover();
          if (resolved !== null) return resolved;
          throw new AppError(503, 'UNAVAILABLE', 'Transaction retry budget exhausted.');
        }
        await delay(Math.random() * Math.min(500, 8 * 2 ** attempt));
      }
    }
  } finally {
    await session.endSession();
  }
}
