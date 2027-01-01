import { Schema, type Connection } from 'mongoose';

const family = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true, ref: 'User' },
    // Older families predate credential versioning and are revoked explicitly on reset.
    passwordChangedAt: { type: Date, immutable: true },
    currentTokenId: { type: Schema.Types.ObjectId, required: true },
    createdAt: { type: Date, required: true, default: Date.now },
    expiresAt: { type: Date, required: true, immutable: true },
    revokedAt: { type: Date, default: null },
    revocationReason: {
      type: String,
      enum: ['REUSE', 'LOGOUT', 'LOGOUT_ALL', 'PASSWORD_RESET'],
      default: null,
    },
  },
  { versionKey: false, collection: 'refreshSessions' },
);
family.index({ userId: 1, revokedAt: 1 });
family.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const token = new Schema(
  {
    familyId: { type: Schema.Types.ObjectId, required: true, ref: 'RefreshSession' },
    digest: { type: String, required: true, select: false, match: /^[a-f0-9]{64}$/ },
    createdAt: { type: Date, required: true, default: Date.now },
    expiresAt: { type: Date, required: true, immutable: true },
    rotatedAt: { type: Date, default: null },
    replacedBy: { type: Schema.Types.ObjectId, default: null },
  },
  { versionKey: false, collection: 'refreshTokens' },
);
token.index({ digest: 1 }, { unique: true });
token.index({ familyId: 1, createdAt: 1 });
token.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export async function sessionModels(db: Connection) {
  const Family = db.model('RefreshSession', family);
  const Token = db.model('RefreshToken', token);
  await Family.createIndexes();
  await Token.createIndexes();
  return { Family, Token };
}
