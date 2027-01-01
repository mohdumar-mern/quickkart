import { Types, type Connection } from 'mongoose';
import { AppError } from '../../common/errors/app-error';
import { createUsers, hashPassword, type Users } from '../users/user.service';
import { credentials } from './auth.validation';
import { sessionModels } from './session.model';
import { digest, newRefreshToken, unauthenticated } from './token.service';

const transactionOptions = {
  readConcern: { level: 'snapshot' },
  writeConcern: { w: 'majority' },
  timeoutMS: 5000,
} as const;

function revoked() {
  return new AppError(401, 'SESSION_REVOKED', 'Session revoked. Sign in again.');
}

export async function resetAdminPassword(db: Connection, input: unknown): Promise<void> {
  const { email, password } = credentials.parse(input);
  const users = await createUsers(db);
  const { Family } = await sessionModels(db);
  const passwordHash = await hashPassword(password);
  await db.transaction(async (session) => {
    const userId = await users.replaceAdminPassword(email, passwordHash, session);
    await Family.updateMany(
      { userId, revokedAt: null },
      { $set: { revokedAt: new Date(), revocationReason: 'PASSWORD_RESET' } },
      { session },
    );
  }, transactionOptions);
}

export async function createSessions(db: Connection, users: Users, lifetimeSeconds: number) {
  const { Family, Token } = await sessionModels(db);

  async function open(userId: string, passwordChangedAt: Date) {
    const familyId = new Types.ObjectId();
    const currentTokenId = new Types.ObjectId();
    const refreshToken = newRefreshToken();
    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + lifetimeSeconds * 1000);
    await db.transaction(async (session) => {
      await Family.create(
        [{ _id: familyId, userId, passwordChangedAt, currentTokenId, createdAt, expiresAt }],
        {
          session,
        },
      );
      await Token.create(
        [{ _id: currentTokenId, familyId, digest: digest(refreshToken), createdAt, expiresAt }],
        { session },
      );
    }, transactionOptions);
    return { sessionId: familyId.toHexString(), refreshToken, expiresAt };
  }

  async function rotate(raw: string) {
    const refreshToken = newRefreshToken();
    const successorId = new Types.ObjectId();
    const result = await db.transaction(async (session) => {
      const previous = await Token.findOne({ digest: digest(raw) }).session(session);
      if (!previous) throw unauthenticated();
      const family = await Family.findById(previous.familyId).session(session);
      if (!family || family.expiresAt.getTime() <= Date.now()) throw unauthenticated();
      if (family.revokedAt) throw revoked();

      if (previous.rotatedAt || !family.currentTokenId.equals(previous._id)) {
        await Family.updateOne(
          { _id: family._id, revokedAt: null },
          { $set: { revokedAt: new Date(), revocationReason: 'REUSE' } },
          { session },
        );
        // Commit the revocation before turning this outcome into an HTTP error.
        return null;
      }

      const user = await users.activeProfile(
        family.userId.toHexString(),
        family.passwordChangedAt,
        session,
      );
      const now = new Date();
      const changed = await Family.updateOne(
        {
          _id: family._id,
          currentTokenId: previous._id,
          revokedAt: null,
          expiresAt: { $gt: now },
        },
        { $set: { currentTokenId: successorId } },
        { session },
      );
      if (!changed.matchedCount) throw unauthenticated();

      const consumed = await Token.updateOne(
        {
          _id: previous._id,
          rotatedAt: null,
          expiresAt: { $gt: now },
        },
        { $set: { rotatedAt: now, replacedBy: successorId } },
        { session },
      );
      if (!consumed.matchedCount) throw unauthenticated();
      await Token.create(
        [
          {
            _id: successorId,
            familyId: family._id,
            digest: digest(refreshToken),
            createdAt: now,
            expiresAt: family.expiresAt,
          },
        ],
        { session },
      );
      return { user, sessionId: family._id.toHexString(), expiresAt: family.expiresAt };
    }, transactionOptions);
    if (!result) throw revoked();
    return { ...result, refreshToken };
  }

  async function authenticate(userId: string, sessionId: string) {
    const family = await Family.findOne({ _id: sessionId, userId, expiresAt: { $gt: new Date() } });
    if (!family) throw unauthenticated();
    if (family.revokedAt) throw revoked();
    return users.activeProfile(userId, family.passwordChangedAt);
  }

  async function logout(raw: string) {
    const token = await Token.findOne({ digest: digest(raw) });
    if (token) {
      await Family.updateOne(
        { _id: token.familyId, revokedAt: null },
        { $set: { revokedAt: new Date(), revocationReason: 'LOGOUT' } },
        { writeConcern: { w: 'majority' } },
      );
    }
  }

  async function logoutAll(userId: string) {
    await db.transaction(async (session) => {
      const now = new Date();
      await Family.updateMany(
        { userId, revokedAt: null, expiresAt: { $gt: now } },
        { $set: { revokedAt: now, revocationReason: 'LOGOUT_ALL' } },
        { session },
      );
    }, transactionOptions);
  }

  return { open, rotate, authenticate, logout, logoutAll };
}
