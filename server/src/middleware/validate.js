const schemasFor = (schemas) => ({
  params: schemas.params,
  query: schemas.query,
  body: schemas.body,
});

/**
 * Zod validation middleware for params/query/body. Invalid input becomes a
 * 400 VALIDATION_ERROR via the central error handler (never a 500 CastError).
 *
 * Parsed values are stored in req.valid.{params,query,body}; Express 5's
 * req.query / req.params getters are never mutated.
 * @param {{ params?: z.ZodTypeAny, query?: z.ZodTypeAny, body?: z.ZodTypeAny }} schemas
 */
export function validate(schemas) {
  const defs = schemasFor(schemas);
  return (req, res, next) => {
    try {
      const valid = {};
      if (defs.params) valid.params = defs.params.parse(req.params ?? {});
      if (defs.query) valid.query = defs.query.parse(req.query ?? {});
      if (defs.body) valid.body = defs.body.parse(req.body ?? {});
      req.valid = valid;
      next();
    } catch (err) {
      next(err);
    }
  };
}

/**
 * Express 5 async handler wrapper (explicitly forwards rejections).
 */
export function wrap(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}
