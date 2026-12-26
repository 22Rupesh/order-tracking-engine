/**
 * Application-level error carrying the canonical error envelope fields.
 */
export class AppError extends Error {
  /**
   * @param {number} status HTTP status code
   * @param {string} code machine-readable code
   * @param {string} message human-readable message
   * @param {unknown} [details]
   */
  constructor(status, code, message, details = null) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (code, message, details = null) => new AppError(400, code, message, details);
export const unauthorized = (code = 'UNAUTHORIZED', message = 'Authentication required', details = null) =>
  new AppError(401, code, message, details);
export const forbidden = (message = 'You do not have permission to perform this action') =>
  new AppError(403, 'FORBIDDEN', message);
export const notFound = (code = 'NOT_FOUND', message = 'Resource not found') => new AppError(404, code, message);
export const conflict = (code, message, details = null) => new AppError(409, code, message, details);

/**
 * Wraps an async Express handler so rejected promises always reach errorHandler.
 * Express 5 handles rejected promises natively, but this keeps behavior explicit.
 */
export function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}
