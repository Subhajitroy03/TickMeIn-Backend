import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { env } from './config/env';
import { errorHandler, notFoundHandler } from './middleware/error-handler';
import { requestContext } from './middleware/request-context';
import { inngestServeHandler } from './inngest';
import { apiRouter } from './routes';

/**
 * Stateless Express app, reusable by Vercel (api/index.ts), local dev (src/server.ts) and tests.
 * No in-memory shared state: sessions, import previews and idempotency all live in PostgreSQL.
 */
export const app = express();

app.disable('x-powered-by');
app.set('trust proxy', 1); // Vercel terminates TLS and forwards the client IP via X-Forwarded-For
app.use(requestContext);
app.use(helmet());
app.use(cors({
  origin: (origin, cb) => cb(null, !origin || env.corsOrigins.includes(origin)), // native app requests have no Origin
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-Id'],
  exposedHeaders: ['X-Request-Id', 'Content-Disposition'],
  maxAge: 600,
}));
// Inngest serving endpoint handles step payloads up to 4MB and performs official SDK signature verification.
app.use('/api/inngest', express.json({ limit: '4mb' }), inngestServeHandler);
// Bulk mail routes permit up to 200KB HTML + 100KB text + 5,000 selected UUIDs (~500KB total).
app.use('/api/v1/admin/events/:eventId/mail', express.json({ limit: '1mb' }));
app.use(express.json({ limit: '100kb' }));

app.get('/', (_req, res) => res.json({
  success: true,
  message: 'Tickmein backend is running',
  data: {
    service: 'tickmein-backend',
    status: 'ok',
    health: '/api/v1/health',
  },
}));
app.get('/health', (_req, res) => res.json({ success: true, message: 'Healthy', data: { status: 'ok' } }));
app.use('/api/v1', apiRouter);

app.use(notFoundHandler);
app.use(errorHandler);
