import express from 'express';
import cors from 'cors';
import swaggerUi from 'swagger-ui-express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openapiSpec } from './docs/openapi.js';
import { requestIdMiddleware } from './middleware/requestId.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { isDbConnected } from './db.js';
import { createAuthRouter } from './routes/auth.routes.js';
import { createEvalRouter } from './routes/eval.routes.js';
import { createOrdersRouter } from './routes/orders.routes.js';
import { createRidersRouter } from './routes/riders.routes.js';
import { createPaymentsRouter } from './routes/payments.routes.js';
import { createSupportRouter } from './routes/support.routes.js';
import { createTrackingRouter } from './routes/tracking.routes.js';
import { createWebDemoRouter } from './routes/webDemo.routes.js';

/**
 * Builds the Express 5 application for a runtime context.
 * @param {any} ctx
 */
export function buildApp(ctx) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(requestIdMiddleware);
  app.use(cors());

  // ---------------------------------------------------------------------------
  // Raw-body payment webhook MUST be mounted before express.json so the exact
  // unmodified bytes are available for HMAC-SHA256 verification (M6).
  // ---------------------------------------------------------------------------
  app.use('/api/payments', createPaymentsRouter(ctx));

  // ---------------------------------------------------------------------------
  // OpenAPI 3.1 docs: raw JSON at /docs/openapi.json, Swagger UI at /docs
  // ---------------------------------------------------------------------------
  app.get('/docs/openapi.json', (req, res) => {
    res.status(200).json(openapiSpec);
  });
  app.get('/openapi.json', (req, res) => res.redirect(302, '/docs/openapi.json'));
  const swaggerSetup = swaggerUi.setup(openapiSpec, {
    customSiteTitle: 'Tomato Live API Docs',
    swaggerOptions: { url: '/docs/openapi.json', persistAuthorization: true },
  });
  // Serve `/docs` directly with 200 HTML (instead of a 301 to `/docs/`) while
  // keeping Swagger UI assets resolving under `/docs/` via the <base> tag.
  const docsHtml = (req, res, next) => {
    let sent = false;
    const capture = {
      send(body) {
        if (sent) return;
        sent = true;
        const html = String(body).replace('<head>', '<head>\n  <base href="/docs/">');
        res.status(200).type('html').send(html);
      },
    };
    swaggerSetup(req, capture, next);
  };
  app.get('/docs', docsHtml);
  app.get('/docs/', docsHtml);
  app.use('/docs', swaggerUi.serve, swaggerSetup);

  app.use(express.json({ limit: '1mb' }));

  // ---------------------------------------------------------------------------
  // Health check
  // ---------------------------------------------------------------------------
  app.get('/healthz', async (req, res) => {
    const mongo = isDbConnected() ? 'connected' : 'disconnected';
    let redis = 'unavailable';
    try {
      const pong = await ctx.redis.ping();
      redis = pong === 'PONG' ? 'ready' : 'unavailable';
    } catch {
      redis = 'unavailable';
    }
    const workers = Boolean(ctx.workerState?.running);
    const ok = mongo === 'connected' && redis === 'ready' && workers;
    res.status(ok ? 200 : 503).json({
      status: ok ? 'ok' : 'degraded',
      mongo,
      redis,
      workers,
    });
  });

  // ---------------------------------------------------------------------------
  // API routes
  // ---------------------------------------------------------------------------
  app.use('/api/auth', createAuthRouter(ctx));
  app.use('/api/eval', createEvalRouter(ctx));
  app.use('/api/orders', createTrackingRouter(ctx));
  app.use('/api/orders', createOrdersRouter(ctx));
  app.use('/api/riders', createRidersRouter(ctx));
  app.use('/api/support', createSupportRouter(ctx));
  app.use('/api/web/demo', createWebDemoRouter(ctx));

  // ---------------------------------------------------------------------------
  // Website: pre-built React SPA in client/dist (npm run build). When the
  // frontend has not been built, `/` falls back to the interactive API docs.
  // ---------------------------------------------------------------------------
  const here = path.dirname(fileURLToPath(import.meta.url));
  const clientDist = path.resolve(here, '../../client/dist');
  const clientIndex = path.join(clientDist, 'index.html');
  const hasWebsite = fs.existsSync(clientIndex);
  if (hasWebsite) {
    app.use(express.static(clientDist, { index: false, maxAge: '1h' }));
  }
  app.get('/', (req, res) => {
    if (hasWebsite) {
      res.sendFile(clientIndex);
      return;
    }
    res.redirect(302, '/docs');
  });
  // SPA history fallback for client-side routes (e.g. /demo). API, docs, health
  // and asset requests are excluded so they keep their normal handlers/404s.
  app.use((req, res, next) => {
    if (!hasWebsite || (req.method !== 'GET' && req.method !== 'HEAD')) {
      next();
      return;
    }
    if (/^\/(?:api|docs|healthz|openapi\.json)(?:\/|$)/.test(req.path)) {
      next();
      return;
    }
    if (path.extname(req.path)) {
      next();
      return;
    }
    res.sendFile(clientIndex);
  });

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

export { errorHandler, notFoundHandler, requestIdMiddleware };
