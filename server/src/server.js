import { pathToFileURL } from 'node:url';
import { createRuntime, closeRuntime } from './runtime.js';
import { buildApp } from './app.js';

/**
 * Service entrypoint. Runs API + SSE + BullMQ workers in one process by default.
 * Set RUN_API=false (npm run worker) for a dedicated worker-only process.
 */
export async function main() {
  const ctx = await createRuntime();
  const { config } = ctx;
  console.log(
    `[tomato-live] connected mongo=${config.mongoUri.replace(/\/\/.*@/, '//***@')} redis ready workers=${ctx.workerState.running}`
  );

  let server = null;
  if (config.runApi) {
    const app = buildApp(ctx);
    server = app.listen(config.port, () => {
      console.log(
        `[tomato-live] listening on http://localhost:${config.port} (docs: /docs, health: /healthz)`
      );
    });
  } else {
    console.log('[tomato-live] worker-only process running (RUN_API=false)');
  }

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[tomato-live] ${signal} received, shutting down...`);
    try {
      if (server) {
        await new Promise((resolve) => {
          server.close(() => resolve());
          // Give SSE streams a moment, then force-close keep-alive sockets.
          setTimeout(() => {
            server.closeAllConnections?.();
            resolve();
          }, 1500).unref?.();
        });
      }
      await closeRuntime(ctx);
    } catch (err) {
      console.error('[tomato-live] shutdown error:', err);
    }
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  return { ctx, server };
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((err) => {
    console.error('[tomato-live] fatal startup error:', err);
    process.exit(1);
  });
}
