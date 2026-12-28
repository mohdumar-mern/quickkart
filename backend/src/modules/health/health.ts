import type { Logger } from 'pino';

type Probe = () => Promise<boolean>;

export interface HealthChecks {
  mongodb: Probe;
  redis: Probe;
  isStopping: () => boolean;
}

export function processInfo() {
  return { timestamp: new Date().toISOString(), uptimeSeconds: Math.floor(process.uptime()) };
}

async function measure(name: string, probe: Probe, logger: Logger) {
  const start = performance.now();
  let timer: NodeJS.Timeout | undefined;
  let healthy = false;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Probe timeout')), 1500);
    });
    healthy = await Promise.race([probe(), deadline]);
  } catch {
    logger.warn({ dependency: name }, 'Dependency probe failed or timed out');
  } finally {
    clearTimeout(timer);
  }
  return {
    status: healthy ? 'up' : 'down',
    responseTimeMs: Math.round(performance.now() - start),
  };
}

export async function readiness(checks: HealthChecks, logger: Logger) {
  const [mongodb, redis] = await Promise.all([
    measure('mongodb', checks.mongodb, logger),
    measure('redis', checks.redis, logger),
  ]);
  const unavailable = checks.isStopping() || mongodb.status === 'down';
  const status = unavailable ? 'unavailable' : redis.status === 'down' ? 'degraded' : 'ready';
  return { status, ...processInfo(), dependencies: { mongodb, redis } };
}
