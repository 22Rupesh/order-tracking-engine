import { ZodError } from 'zod';
import { AppError } from '../errors.js';

/**
 * 404 fallback for unknown routes: still returns the canonical envelope.
 */
export function notFoundHandler(req, res, next) {
  next(new AppError(404, 'NOT_FOUND', `Route ${req.method} ${req.originalUrl} not found`));
}

export function formatZodIssues(err) {
  return err.issues.map((issue) => ({
    path: issue.path.join('.') || '(root)',
    message: issue.message,
    code: issue.code,
  }));
}

/**
 * Centralized error handler. Every non-2xx JSON response uses:
 * { error: { code, message, details, request_id } }
 */
// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, next) {
  if (res.headersSent) {
    // SSE or streaming responses: nothing sensible to send as JSON.
    if (!res.writableEnded) res.end();
    return;
  }

  let status = 500;
  let code = 'INTERNAL_ERROR';
  let message = 'Internal server error';
  let details = null;

  if (err instanceof AppError) {
    status = err.status;
    code = err.code;
    message = err.message;
    details = err.details ?? null;
  } else if (err instanceof ZodError) {
    status = 400;
    code = 'VALIDATION_ERROR';
    message = 'Request validation failed';
    details = formatZodIssues(err);
  } else if (err?.name === 'CastError') {
    status = 400;
    code = 'VALIDATION_ERROR';
    message = `Invalid value for ${err.path || 'field'}`;
    details = [{ path: err.path || 'field', message: 'Invalid identifier or value' }];
  } else if (err?.name === 'ValidationError' && err?.errors) {
    status = 400;
    code = 'VALIDATION_ERROR';
    message = 'Request validation failed';
    details = Object.values(err.errors).map((e) => ({
      path: e.path || 'body',
      message: e.message,
    }));
  } else if (err?.code === 11000) {
    status = 409;
    code = 'CONFLICT';
    message = 'Duplicate resource';
    details = null;
  } else if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && err?.status === 400)) {
    status = 400;
    code = 'INVALID_JSON';
    message = 'Request body contains invalid JSON';
    details = null;
  } else if (err?.type === 'entity.too.large') {
    status = 413;
    code = 'PAYLOAD_TOO_LARGE';
    message = 'Request body is too large';
    details = null;
  } else if (err?.status === 400 && err?.expose) {
    status = 400;
    code = 'BAD_REQUEST';
    message = err.message || 'Bad request';
    details = null;
  }

  if (status >= 500) {
    console.error('[error]', req.method, req.originalUrl, err);
  }

  res.status(status).json({
    error: {
      code,
      message,
      details,
      request_id: req.id || 'unknown',
    },
  });
}
