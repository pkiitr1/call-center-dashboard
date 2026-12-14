// Entry point: reads configuration, opens the store, starts the HTTP server.
import { openStore } from './store.js';
import { createApp } from './app.js';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const minLevel = LEVELS[process.env.LOG_LEVEL ?? 'info'] ?? LEVELS.info;

// One JSON object per line, so a hosting platform's log search can filter on fields.
function log(level, msg, fields = {}) {
  if (LEVELS[level] < minLevel) return;
  const line = JSON.stringify({ t: new Date().toISOString(), level, msg, ...fields });
  (level === 'error' || level === 'warn' ? process.stderr : process.stdout).write(line + '\n');
}

const secret = process.env.WEBHOOK_SECRET;
if (!secret) {
  log('error', 'WEBHOOK_SECRET is not set; refusing to start without it (see .env.example)');
  process.exit(1);
}

const port = Number(process.env.PORT ?? 3000);
const dbPath = process.env.DATABASE_PATH ?? './data/events.db';
const store = openStore(dbPath);
const server = createApp({ store, secret, log });

server.listen(port, () => {
  log('info', 'listening', {
    port,
    db: dbPath,
    dashboard: `http://localhost:${port}/`,
    webhook: `http://localhost:${port}/webhooks/calls`,
    stats: `http://localhost:${port}/api/stats?run_id=<run_id>`,
  });
});

function shutdown(signal) {
  log('info', 'shutting down', { signal });
  server.close(() => {
    store.close();
    process.exit(0);
  });
  server.closeAllConnections?.();
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
