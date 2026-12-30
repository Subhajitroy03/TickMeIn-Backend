// Local development / long-running host only. Vercel uses api/index.ts instead.
import { app } from './app';
import { closeDb } from './config/database';
import { env } from './config/env';
import { logger, serializeError } from './utils/logger';

const SHUTDOWN_TIMEOUT_MS = 10_000;
let shuttingDown = false;

const server = app.listen(env.PORT, () => {
  logger.info(`Tickmein backend listening on http://localhost:${env.PORT}`);
});

function shutdown(reason: string, exitCode: number) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ reason, exitCode }, 'Shutting down server');

  const forceTimer = setTimeout(() => {
    logger.error({ reason }, 'Forced exit after shutdown timeout');
    process.exit(exitCode || 1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceTimer.unref();

  server.close((closeErr) => {
    if (closeErr) {
      logger.error({ err: serializeError(closeErr) }, 'Error closing HTTP server');
    }
    closeDb()
      .catch((dbErr) => {
        logger.error({ err: serializeError(dbErr) }, 'Error closing database pool');
      })
      .finally(() => {
        clearTimeout(forceTimer);
        process.exit(exitCode);
      });
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM', 0));
process.on('SIGINT', () => shutdown('SIGINT', 0));

// Never swallow fatal errors or keep serving from an unrecoverable process state.
process.on('uncaughtException', (err) => {
  logger.fatal({ err: serializeError(err) }, 'Uncaught exception');
  shutdown('uncaughtException', 1);
});

process.on('unhandledRejection', (reason) => {
  logger.fatal({ err: serializeError(reason) }, 'Unhandled promise rejection');
  shutdown('unhandledRejection', 1);
});
