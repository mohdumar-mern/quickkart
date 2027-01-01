import type { ConnectOptions } from 'mongoose';

export const databaseOptions: ConnectOptions = {
  bufferCommands: false,
  autoIndex: false,
  serverSelectionTimeoutMS: 3000,
  connectTimeoutMS: 3000,
  maxPoolSize: 10,
  minPoolSize: 0,
  waitQueueTimeoutMS: 2000,
};
