import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { env } from './config/env';
import { errorHandler, notFoundHandler } from './middleware/error-handler';
import { rateLimit } from './middleware/rate-limit';
import { requestContext } from './middleware/request-context';
import { apiRouter } from './routes';

/**
 * Stateless Express app, reusable by Vercel (api/index.ts), local dev (src/server.ts) and tests.
 * No in-memory shared state: sessions, import previews, idempotency and rate limits all live in PostgreSQL.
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
  exposedHeaders: ['X-Request-Id', 'Retry-After', 'Content-Disposition'],
  maxAge: 600,
}));
app.use(express.json({ limit: '100kb' }));

// Coarse per-IP limiter. Check-ins have their own per-counter limiter (20 devices may share one venue NAT IP).
const globalLimiter = rateLimit({ name: 'global', windowSec: 60, max: env.RATE_LIMIT_GLOBAL_PER_MIN });
app.use('/api', (req, res, next) =>
  req.path.startsWith('/v1/checkins') || req.path === '/v1/health' ? next() : globalLimiter(req, res, next));

app.get('/', (_req, res) => res.json({
  success: true,
  message: 'KRATU backend is running',
  data: {
    service: 'kratu-backend',
    status: 'ok',
    health: '/api/v1/health',
  },
}));
app.get('/health', (_req, res) => res.json({ success: true, message: 'Healthy', data: { status: 'ok' } }));
app.use('/api/v1', apiRouter);

app.use(notFoundHandler);
app.use(errorHandler);
