import { Schema, type Connection } from 'mongoose';

export const roles = ['CUSTOMER', 'ADMIN'] as const;
export type Role = (typeof roles)[number];

const schema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 100 },
    email: { type: String, required: true, trim: true, lowercase: true, maxlength: 254 },
    passwordHash: { type: String, required: true, select: false, maxlength: 512 },
    role: { type: String, enum: roles, required: true, default: 'CUSTOMER' },
    status: { type: String, enum: ['ACTIVE', 'DISABLED'], required: true, default: 'ACTIVE' },
    passwordChangedAt: { type: Date, default: Date.now, required: true },
  },
  {
    timestamps: true,
    versionKey: false,
    collection: 'users',
  },
);
schema.index({ email: 1 }, { unique: true });
function omitPassword(_document: unknown, value: object) {
  Reflect.deleteProperty(value, 'passwordHash');
}
schema.set('toJSON', { transform: omitPassword });
schema.set('toObject', { transform: omitPassword });

export function userModel(db: Connection) {
  return db.model('User', schema);
}
