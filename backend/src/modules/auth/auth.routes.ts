import { parse } from 'cookie';
import { Router, type CookieOptions, type Request, type Response } from 'express';
import type { Redis } from 'ioredis';
import { AppError } from '../../common/errors/app-error';
import { authenticate, principal } from '../../common/middleware/authenticate';
import { rateLimit } from '../../common/middleware/rate-limit';
import type { Config } from '../../config/env';
import type { Auth } from './auth.service';

export function authRoutes(config: Config, auth: Auth, redis: Redis, namespace = 'quickkart:auth') {
  const router = Router();
  const name = config.REFRESH_COOKIE_NAME;
  const cookie: CookieOptions = {
    path: `/api/${config.API_VERSION}/auth`,
    httpOnly: true,
    sameSite: 'strict',
    secure: config.NODE_ENV === 'production',
  };
  function readCookie(req: Request) {
    return parse(req.headers.cookie ?? '')[name];
  }
  function sendGrant(
    res: Response,
    requestId: Request['id'],
    grant: Awaited<ReturnType<Auth['login']>>,
  ) {
    res.cookie(name, grant.refreshToken, { ...cookie, expires: grant.expiresAt });
    res.json({ data: grant.data, requestId });
  }

  router.use((req, _res, next) => {
    if (req.method === 'POST' && !config.CORS_ORIGINS.includes(req.get('origin') ?? '')) {
      throw new AppError(403, 'ORIGIN_DENIED', 'Trusted origin required.');
    }
    next();
  });

  router.post(
    '/register',
    rateLimit(redis, `${namespace}:register`, config.AUTH_REGISTER_LIMIT),
    async (req, res) => {
      const data = await auth.register(req.body);
      res.status(201).json({ data, requestId: req.id });
    },
  );
  router.post(
    '/login',
    rateLimit(redis, `${namespace}:login`, config.AUTH_LOGIN_LIMIT),
    async (req, res) => {
      sendGrant(res, req.id, await auth.login(req.body));
    },
  );
  router.post(
    '/refresh',
    rateLimit(redis, `${namespace}:refresh`, config.AUTH_REFRESH_LIMIT),
    async (req, res) => {
      sendGrant(res, req.id, await auth.refresh(readCookie(req)));
    },
  );
  router.get('/me', authenticate(auth), (req, res) => {
    res.json({ data: principal(req), requestId: req.id });
  });
  router.post('/logout', async (req, res) => {
    await auth.logout(readCookie(req));
    res.clearCookie(name, cookie).json({ data: { loggedOut: true }, requestId: req.id });
  });
  router.post('/logout-all', authenticate(auth), async (req, res) => {
    await auth.logoutAll(principal(req).id);
    res.clearCookie(name, cookie).json({ data: { loggedOut: true }, requestId: req.id });
  });
  return router;
}
