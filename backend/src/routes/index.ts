import { Router } from 'express';
import { processInfo, readiness, type HealthChecks } from '../modules/health/health';

export function createRoutes(version: string, checks: HealthChecks) {
  const router = Router();
  const health = `/api/${version}/health`;

  router.get(['/health', health], (req, res) => {
    res.json({ data: { status: 'alive', ...processInfo() }, requestId: req.id });
  });

  router.get(['/health/ready', `${health}/ready`], async (req, res) => {
    const data = await readiness(checks, req.log);
    if (data.status === 'unavailable') {
      res.status(503).json({
        error: { code: 'UNAVAILABLE', message: 'Service is not ready.', details: data },
        requestId: req.id,
      });
      return;
    }
    res.json({ data, requestId: req.id });
  });

  return router;
}
