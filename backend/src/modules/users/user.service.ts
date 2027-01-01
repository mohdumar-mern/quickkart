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

export async function createUsers(db: Connection) {
  const User = userModel(db);
  await User.createIndexes();
  // Unknown addresses still pay the verification cost of a real login.
  const dummyHash = await argon2.hash(randomBytes(32), options);

  async function create(input: { name: string; email: string; password: string }, role: Role) {
    const passwordHash = await argon2.hash(input.password, options);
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
    return profile(user);
  }

  async function activeProfile(id: string, session?: ClientSession) {
    const user = await User.findOne({ _id: id, status: 'ACTIVE' }).session(session ?? null);
    if (!user) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required.');
    return profile(user);
  }

  return { create, verify, activeProfile };
}

export type Users = Awaited<ReturnType<typeof createUsers>>;
