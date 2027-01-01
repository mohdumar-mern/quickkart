import { Router, type RequestHandler } from 'express';
import type { Connection } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../common/errors/app-error';
import { authenticate, authorize, principal } from '../../common/middleware/authenticate';
import type { Auth } from '../auth/auth.service';
import { listing, identifier, history, keySchema, parseAdjustment } from './inventory.validation';
import { adjustStock } from './inventory.service';
import { inventoryDetail, listInventory, listMovements } from './inventory.queries';

// Bound pressure on the shared ten-connection pool. Several writers can still
// race here and across processes, so correctness always rests on the transaction.
function adjustmentCapacity() {
  let active = 0;
  const waiting = new Set<() => void>();
  function busy() {
    return new AppError(503, 'UNAVAILABLE', 'Inventory busy. Retry with the same key.');
  }
  return async function run<T>(work: () => Promise<T>): Promise<T> {
    if (active < 4) active++;
    else {
      if (waiting.size >= 256) throw busy();
      await new Promise<void>((resolve, reject) => {
        const resume = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          waiting.delete(resume);
          reject(busy());
        }, 15000);
        waiting.add(resume);
      });
    }
    try {
      return await work();
    } finally {
      const next = waiting.values().next();
      if (next.done) active--;
      else {
        waiting.delete(next.value);
        next.value();
      }
    }
  };
}

export function inventoryRoutes(auth: Auth, db: Connection) {
  const runAdjustment = adjustmentCapacity();
  const router = Router();
  const admin = [authenticate(auth), authorize('ADMIN')];
  const empty = z.strictObject({});
  const noBody = empty.optional();
  const list =
    (general: boolean): RequestHandler =>
    async (req, res) => {
      noBody.parse(req.body);
      const query = listing.parse(req.query);
      if (general && query.saleId)
        throw new AppError(400, 'VALIDATION_ERROR', 'Only general inventory is supported.');
      res.json({ ...(await listInventory(db, query, general)), requestId: req.id });
    };
  router.get('/admin/inventory', ...admin, list(true));
  router.get('/inventory', ...admin, list(false));
  router.get('/admin/inventory/:productId', ...admin, async (req, res) => {
    noBody.parse(req.body);
    empty.parse(req.query);
    const data = await inventoryDetail(db, identifier.parse(req.params.productId));
    res.json({ data, requestId: req.id });
  });
  router.get(
    ['/admin/inventory/:productId/movements', '/inventory/movements'],
    ...admin,
    async (req, res) => {
      noBody.parse(req.body);
      const query = history.parse(req.query);
      if (req.params.productId) {
        if (query.productId)
          throw new AppError(400, 'VALIDATION_ERROR', 'Product ID already supplied.');
        query.productId = identifier.parse(req.params.productId);
        await inventoryDetail(db, query.productId);
      }
      res.json({ ...(await listMovements(db, query)), requestId: req.id });
    },
  );
  router.post(
    ['/admin/inventory/:productId/adjustments', '/inventory/adjustments'],
    ...admin,
    async (req, res) => {
      const start = performance.now();
      empty.parse(req.query);
      const header = req.get('Idempotency-Key');
      if (!header) throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key required.');
      const key = keySchema.parse(header);
      const input = parseAdjustment(req.body, req.params.productId);
      const adminId = principal(req).id;
      const { data, replayed, retries } = await runAdjustment(() =>
        adjustStock(db, input, adminId, key),
      );
      req.log.info(
        {
          operation: 'adjustStock',
          adminId,
          productId: input.productId,
          inventoryId: data.inventoryId,
          movementId: data.id,
          retryCount: retries,
          durationMs: performance.now() - start,
          outcome: replayed ? 'replayed' : 'committed',
        },
        'Inventory adjustment',
      );
      res.setHeader('Idempotency-Replayed', String(replayed));
      res.status(201).json({ data, requestId: req.id });
    },
  );
  return router;
}
