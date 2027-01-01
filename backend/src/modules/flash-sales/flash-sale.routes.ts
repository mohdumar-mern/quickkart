import { Router, type RequestHandler } from 'express';
import type { Connection } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../common/errors/app-error';
import { authenticate, authorize, principal } from '../../common/middleware/authenticate';
import type { Auth } from '../auth/auth.service';
import { identifier, keySchema } from '../inventory/inventory.validation';
import { serverTime, type Clock } from './flash-sale.policy';
import { originalView, readSales } from './flash-sale.queries';
import { createSale, cancelSale } from './flash-sale.service';
import { adminList, originalList, publicList, parseSale } from './flash-sale.validation';

export function saleRoutes(auth: Auth, db: Connection, clock: Clock = serverTime) {
  const router = Router();
  const admin = [authenticate(auth), authorize('ADMIN')];
  const empty = z.strictObject({});
  function read(privileged: boolean, legacy = false): RequestHandler {
    return async (req, res) => {
      empty.optional().parse(req.body);
      const id = req.params.id ? identifier.parse(req.params.id) : undefined;
      if (id) empty.parse(req.query);
      const query = (privileged ? adminList : legacy ? originalList : publicList).parse(req.query);
      res.json({
        ...(await readSales(db, query, clock(), privileged, legacy, id)),
        requestId: req.id,
      });
    };
  }
  function write(cancel: boolean, legacy = false): RequestHandler {
    return async (req, res) => {
      const start = performance.now();
      empty.parse(req.query);
      const header = req.get('Idempotency-Key');
      if (!header) throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key required.');
      const key = keySchema.parse(header),
        actor = principal(req).id;
      const { data, replayed, retries } = cancel
        ? await cancelSale(db, identifier.parse(req.params.id), req.body, actor, key, clock)
        : await createSale(db, parseSale(req.body, legacy), actor, key, clock);
      req.log.info(
        {
          operation: cancel ? 'cancelSale' : 'createSale',
          adminId: actor,
          saleId: data.id,
          productId: data.productId,
          retryCount: retries,
          outcome: replayed ? 'replayed' : 'committed',
          durationMs: performance.now() - start,
        },
        'Flash sale mutation',
      );
      res.setHeader('Idempotency-Replayed', String(replayed));
      res
        .status(cancel ? 200 : 201)
        .json({ data: legacy ? originalView(data) : data, requestId: req.id });
    };
  }
  router.get(['/flash-sales', '/flash-sales/:id'], read(false));
  router.get(['/sales', '/sales/:id'], read(false, true));
  router.get(['/admin/flash-sales', '/admin/flash-sales/:id'], ...admin, read(true));
  router.post('/admin/flash-sales', ...admin, write(false));
  router.post('/sales', ...admin, write(false, true));
  router.post('/admin/flash-sales/:id/cancel', ...admin, write(true));
  return router;
}
