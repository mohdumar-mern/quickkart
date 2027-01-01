import { randomBytes } from 'node:crypto';
import argon2 from 'argon2';
import type { ClientSession, Connection, Types } from 'mongoose';
import { AppError } from '../../common/errors/app-error';
import { userModel, type Role } from './user.model';

export interface Profile {
  id: string;
  name: string;
  email: string;
  role: Role;
}

function profile(user: Omit<Profile, 'id'> & { _id: Types.ObjectId }): Profile {
  return { id: user._id.toHexString(), name: user.name, email: user.email, role: user.role };
}

const options = { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 } as const;

export function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, options);
}

export async function lookupActiveAdmin(db: Connection, email: string): Promise<string> {
  const admin = await userModel(db)
    .findOne({ email, role: 'ADMIN', status: 'ACTIVE' })
    .select('_id');
  if (!admin) throw new AppError(404, 'NOT_FOUND', 'Active administrator required.');
  return admin._id.toHexString();
}

export async function createUsers(db: Connection) {
  const User = userModel(db);
  await User.createIndexes();
  // Unknown addresses still pay the verification cost of a real login.
  const dummyHash = await argon2.hash(randomBytes(32), options);

  async function create(input: { name: string; email: string; password: string }, role: Role) {
    const passwordHash = await hashPassword(input.password);
    try {
      return profile(
        await User.create({ name: input.name, email: input.email, passwordHash, role }),
      );
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 11000) {
        throw new AppError(409, 'EMAIL_TAKEN', 'This email is already registered.');
      }
      throw error;
    }
  }

  async function verify(email: string, password: string) {
    const user = await User.findOne({ email }).select('+passwordHash');
    const valid = await argon2.verify(user?.passwordHash ?? dummyHash, password);
    if (!valid || !user || user.status !== 'ACTIVE') {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
    }
    return { user: profile(user), passwordChangedAt: user.passwordChangedAt };
  }

  async function activeProfile(
    id: string,
    passwordChangedAt?: Date | null,
    session?: ClientSession,
  ) {
    const user = await User.findOne({
      _id: id,
      status: 'ACTIVE',
      ...(passwordChangedAt && { passwordChangedAt }),
    }).session(session ?? null);
    if (!user) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required.');
    return profile(user);
  }

  async function activeAdminId(email: string): Promise<string> {
    return lookupActiveAdmin(db, email);
  }

  async function replaceAdminPassword(
    email: string,
    passwordHash: string,
    session: ClientSession,
  ): Promise<string> {
    const admin = await User.findOne({ email, role: 'ADMIN' })
      .select('passwordChangedAt')
      .session(session);
    if (!admin) throw new AppError(404, 'NOT_FOUND', 'Administrator account required.');
    // Keep the credential version distinct even for resets in the same millisecond.
    const passwordChangedAt = new Date(Math.max(Date.now(), admin.passwordChangedAt.getTime() + 1));
    const result = await User.updateOne(
      { _id: admin._id, email, role: 'ADMIN' },
      { $set: { passwordHash, passwordChangedAt } },
      { session, runValidators: true },
    );
    if (!result.matchedCount)
      throw new AppError(404, 'NOT_FOUND', 'Administrator account required.');
    return admin._id.toHexString();
  }

  return { create, verify, activeProfile, activeAdminId, replaceAdminPassword };
}

export type Users = Awaited<ReturnType<typeof createUsers>>;
