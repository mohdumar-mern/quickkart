export class AppError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 413 | 415 | 503,
    readonly code: string,
    publicMessage: string,
  ) {
    super(publicMessage);
  }
}
