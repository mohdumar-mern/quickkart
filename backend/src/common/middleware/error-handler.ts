import type { ErrorRequestHandler, RequestHandler } from 'express';
import { mongo } from 'mongoose';
import { ZodError } from 'zod';
import { AppError } from '../errors/app-error';

export const notFound: RequestHandler = (_req, _res, next) => {
  next(new AppError(404, 'NOT_FOUND', 'Resource not found.'));
};

function publicError(error: unknown) {
  if (error instanceof AppError) return error;
  if (error instanceof mongo.MongoError) {
    return new AppError(503, 'UNAVAILABLE', 'Database operation unavailable.');
  }
  // Express rejects malformed percent-encoded route parameters before Zod sees the ID.
  if (
    error instanceof ZodError ||
    (error instanceof URIError && 'status' in error && error.status === 400)
  ) {
    return new AppError(400, 'VALIDATION_ERROR', 'Invalid request.');
  }
  if (error instanceof Error && 'type' in error) {
    switch (error.type) {
      case 'entity.parse.failed':
        return new AppError(400, 'VALIDATION_ERROR', 'Invalid JSON body.');
      case 'entity.too.large':
        return new AppError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds 64 KiB.');
      case 'charset.unsupported':
      case 'encoding.unsupported':
        return new AppError(415, 'UNSUPPORTED_ENCODING', 'Unsupported request encoding.');
    }
  }
  return { status: 500, code: 'INTERNAL_ERROR', message: 'Internal server error.' };
}

export const errorHandler: ErrorRequestHandler = (error: unknown, req, res, next) => {
  if (res.headersSent) {
    req.log.error('Request failed after response started');
    next(new Error('Response interrupted'));
    return;
  }
  const { status, code, message } = publicError(error);
  if (status === 500) {
    req.log.error(
      { code, kind: error instanceof Error ? error.constructor.name : typeof error },
      'Request failed',
    );
  }
  res.status(status).json({ error: { code, message }, requestId: req.id });
};
