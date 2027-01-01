import type { Connection } from 'mongoose';
import type { Config } from '../../config/env';
import { createUsers, type Profile } from '../users/user.service';
import { credentials, registration, refreshCookie } from './auth.validation';
import { createSessions } from './session.service';
import { accessTokens, unauthenticated } from './token.service';

export async function createAuth(config: Config, db: Connection) {
  const users = await createUsers(db);
  const sessions = await createSessions(db, users, config.REFRESH_TOKEN_EXPIRES_IN);
  const tokens = accessTokens(config);

  function grant(user: Profile, session: Awaited<ReturnType<typeof sessions.open>>) {
    return {
      data: { user, ...tokens.issue(user.id, session.sessionId, session.expiresAt) },
      refreshToken: session.refreshToken,
      expiresAt: session.expiresAt,
    };
  }

  async function login(body: unknown) {
    const { email, password } = credentials.parse(body);
    const { user, passwordChangedAt } = await users.verify(email, password);
    return grant(user, await sessions.open(user.id, passwordChangedAt));
  }

  async function refresh(cookie: string | undefined) {
    const parsed = refreshCookie.safeParse(cookie);
    if (!parsed.success) throw unauthenticated();
    const session = await sessions.rotate(parsed.data);
    return grant(session.user, session);
  }

  async function authenticate(token: string) {
    const { userId, sessionId } = tokens.verify(token);
    return { user: await sessions.authenticate(userId, sessionId), sessionId };
  }

  async function logout(cookie: string | undefined) {
    const parsed = refreshCookie.safeParse(cookie);
    if (parsed.success) await sessions.logout(parsed.data);
  }

  return {
    register: (body: unknown) => users.create(registration.parse(body), 'CUSTOMER'),
    login,
    refresh,
    authenticate,
    logout,
    logoutAll: sessions.logoutAll,
  };
}

export type Auth = Awaited<ReturnType<typeof createAuth>>;
