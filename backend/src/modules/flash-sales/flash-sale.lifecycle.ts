import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Types, type Connection } from 'mongoose';
import type { Logger } from 'pino';
import { transaction } from '../../infrastructure/database/transaction';
import { AppError } from '../../common/errors/app-error';
import { sales, validator, type Sale } from './flash-sale.model';
import { serverTime, effectiveStatus, type Clock } from './flash-sale.policy';
import { closeSale, missingSale } from './flash-sale.service';

function decision(s: Sale, now: Date) {
  const status = effectiveStatus(s, now);
  if (status === 'ENDED' && !s.finalizedAt) return 'settle';
  if (status === 'ACTIVE' && !s.activatedAt) return 'activate';
  return 'skip';
}
export function advanceSale(db: Connection, id: Types.ObjectId, clock: Clock = serverTime) {
  const table = sales(db);
  let expected: 'activate' | 'settle' | 'skip' = 'skip';
  let retries = 0;
  return transaction<{ outcome: 'activate' | 'settle' | 'skip' | 'resolved'; retries: number }>(
    db,
    async (session, attempt) => {
      retries = attempt;
      const s = await table.findOne({ _id: id }, { session });
      if (!s) throw missingSale();
      const now = clock();
      expected = decision(s, now);
      if (expected === 'settle') await closeSale(db, session, s, now);
      if (expected === 'activate') {
        const write = await table.updateOne(
          {
            _id: id,
            revision: s.revision,
            cancelledAt: null,
            activatedAt: null,
            startsAt: { $lte: now },
            endsAt: { $gt: now },
          },
          { $set: { activatedAt: now, updatedAt: now }, $inc: { revision: 1 } },
          { session },
        );
        if (!write.matchedCount)
          throw new AppError(409, 'FLASH_SALE_NOT_ACTIVE', 'Sale window changed.');
      }
      return { outcome: expected, retries };
    },
    async () => {
      const found = await table.findOne({ _id: id }, { readConcern: { level: 'majority' } });
      if (!found || !(expected === 'activate' ? found.activatedAt : found.finalizedAt)) return null;
      return { outcome: 'resolved' as const, retries };
    },
  );
}

// Independent keyset cursors prevent a failed row from starving later work.
export function lifecycle(db: Connection, clock: Clock = serverTime) {
  let checkedThrough: Types.ObjectId | undefined;
  const cursors = new Map<string, { at: Date; id: Types.ObjectId }>();
  return async function scan(dryRun = false, signal?: AbortSignal) {
    const started = performance.now();
    const summary = {
      jobId: randomUUID(),
      operation: 'saleLifecycle',
      dryRun,
      activate: 0,
      settle: 0,
      resolved: 0,
      skip: 0,
      failed: 0,
      retryCount: 0,
      failures: [] as { saleId: string; code: string }[],
      more: false,
    };
    const now = clock();
    // Inspect a rotating bounded page for invalid imported lifecycle metadata.
    // No automatic repairs. The full stock audit runs separately.
    const inspected = await sales(db)
      .aggregate<{ _id: Types.ObjectId; invalid: boolean }>([
        { $match: checkedThrough ? { _id: { $gt: checkedThrough } } : {} },
        { $sort: { _id: 1 } },
        { $limit: 50 },
        { $project: { invalid: { $not: [validator.$expr] } } },
      ])
      .toArray();
    for (const row of inspected)
      if (row.invalid) {
        summary.failed++;
        summary.failures.push({ saleId: row._id.toHexString(), code: 'INVALID_LIFECYCLE' });
      }
    if (!dryRun) checkedThrough = inspected.length === 50 ? inspected.at(-1)?._id : undefined;
    for (const field of ['endsAt', 'startsAt'] as const) {
      const cursor = cursors.get(field);
      const conditions =
        field === 'endsAt'
          ? { endsAt: { $lte: now } }
          : { activatedAt: null, startsAt: { $lte: now }, endsAt: { $gt: now } };
      const rows = await sales(db)
        .find({
          cancelledAt: null,
          finalizedAt: null,
          ...conditions,
          ...(cursor && {
            $or: [{ [field]: { $gt: cursor.at } }, { [field]: cursor.at, _id: { $gt: cursor.id } }],
          }),
        })
        .sort({ [field]: 1, _id: 1 })
        .limit(51)
        .toArray();
      for (const sale of rows.slice(0, 50)) {
        if (signal?.aborted) break;
        try {
          if (dryRun) summary[decision(sale, now)]++;
          else {
            const result = await advanceSale(db, sale._id, clock);
            summary[result.outcome]++;
            summary.retryCount += result.retries;
          }
        } catch (error) {
          summary.failed++;
          summary.failures.push({
            saleId: sale._id.toHexString(),
            code: error instanceof AppError ? error.code : 'UNAVAILABLE',
          });
        }
        if (!dryRun) cursors.set(field, { at: sale[field], id: sale._id });
      }
      if (rows.length <= 50 && !dryRun) cursors.delete(field);
      if (rows.length > 50) summary.more = true;
      if (signal?.aborted) break;
    }
    return { ...summary, durationMs: performance.now() - started };
  };
}
export async function runLifecycle(db: Connection, logger: Logger, signal: AbortSignal) {
  const scan = lifecycle(db);
  while (!signal.aborted) {
    try {
      const report = await scan(false, signal);
      if (report.failed) logger.error(report, 'Flash sale transitions need retry');
      else if (report.activate || report.settle || report.resolved)
        logger.info(report, 'Flash sale transitions committed');
    } catch (error) {
      logger.error(
        {
          operation: 'saleLifecycle',
          jobId: randomUUID(),
          kind: error instanceof Error ? error.name : 'Unknown',
        },
        'Flash sale scan failed',
      );
    }
    await delay(10000, undefined, { signal }).catch(() => undefined);
  }
}
