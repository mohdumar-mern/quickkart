import type { Request, RequestHandler } from 'express';
import type { Auth } from '../../modules/auth/auth.service';
import { unauthenticated } from '../../modules/auth/token.service';
import type { Role } from '../../modules/users/user.model';
import { AppError } from '../errors/app-error';

declare module 'express-serve-static-core' {
  interface Request {
    auth?: Awaited<ReturnType<Auth['authenticate']>>;
  }
}

export function authenticate(auth: Auth): RequestHandler {
  return async (req, _res, next) => {
    const token = /^Bearer ([^\s]+)$/i.exec(req.get('authorization') ?? '')?.[1];
    if (!token) throw unauthenticated();
    req.auth = await auth.authenticate(token);
    next();
  };
}

export function principal(req: Request) {
  if (!req.auth) throw unauthenticated();
  return req.auth.user;
}

export function authorize(...allowed: Role[]): RequestHandler {
  return (req, _res, next) => {
    if (!allowed.includes(principal(req).role))
      throw new AppError(403, 'FORBIDDEN', 'Insufficient permissions.');
    next();
  };
}
