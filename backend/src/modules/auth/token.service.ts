import { createHash, randomBytes, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { AppError } from '../../common/errors/app-error';
import type { Config } from '../../config/env';

const id = z.string().regex(/^[0-9a-f]{24}$/);
const claims = z.object({
  sub: id,
  sid: id,
  iat: z.int().positive(),
  exp: z.int().positive(),
  iss: z.string(),
  aud: z.string(),
  jti: z.uuid(),
  purpose: z.literal('access'),
});

export function unauthenticated() {
  return new AppError(401, 'UNAUTHENTICATED', 'Valid credentials required.');
}

export function accessTokens(config: Config) {
  const key = Buffer.from(config.JWT_ACCESS_SECRET, 'base64url');
  const issuer = config.JWT_ISSUER;
  const audience = config.JWT_AUDIENCE;

  function issue(userId: string, sessionId: string, deadline: Date) {
    const now = Math.floor(Date.now() / 1000);
    const expiresIn = Math.min(
      config.JWT_ACCESS_EXPIRES_IN,
      Math.floor(deadline.getTime() / 1000) - now,
    );
    if (expiresIn < 1) throw unauthenticated();
    const accessToken = jwt.sign({ sid: sessionId, purpose: 'access', iat: now }, key, {
      subject: userId,
      jwtid: randomUUID(),
      issuer,
      audience,
      algorithm: 'HS256',
      expiresIn,
    });
    return { accessToken, expiresIn };
  }

  function verify(token: string) {
    let decoded: unknown;
    try {
      decoded = jwt.verify(token, key, { algorithms: ['HS256'], issuer, audience });
    } catch (error) {
      if (error instanceof jwt.JsonWebTokenError) throw unauthenticated();
      throw error;
    }
    const parsed = claims.safeParse(decoded);
    if (!parsed.success) throw unauthenticated();
    const { sub, sid, iat, exp } = parsed.data;
    if (
      iat > Math.floor(Date.now() / 1000) ||
      exp <= iat ||
      exp - iat > config.JWT_ACCESS_EXPIRES_IN
    ) {
      throw unauthenticated();
    }
    return { userId: sub, sessionId: sid };
  }
  return { issue, verify };
}

export function digest(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

export function newRefreshToken() {
  return randomBytes(32).toString('base64url');
}
