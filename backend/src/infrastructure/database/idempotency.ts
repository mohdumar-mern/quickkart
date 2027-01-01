import { setTimeout as delay } from 'node:timers/promises';
import { AppError } from '../../common/errors/app-error';
import { createHash } from 'node:crypto';

export function keyDigest(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

// The transaction lost a unique binding race. Wait for majority visibility
// outside its aborted snapshot before reporting an unresolved result.
export async function resolveDuplicate<T>(lookup: () => Promise<T | null>): Promise<T> {
  for (const ms of [25, 75, 200]) {
    await delay(ms);
    const found = await lookup();
    if (found !== null) return found;
  }
  throw new AppError(503, 'UNAVAILABLE', 'Retry with the original key.');
}
