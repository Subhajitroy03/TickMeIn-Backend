import type { Logger } from 'pino';
import type { Counter, CounterSession } from '../db/schema';

export interface AuthClaims {
  role: 'admin' | 'counter';
  sub: string;
  sid?: string;
  jti?: string;
  roleId?: string | null;
  permissions?: string[];
  isRootAdmin?: boolean;
  exp: number;
  /** Signature valid but past `exp` (checked against the app clock). */
  expired: boolean;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      id: string;
      log: Logger;
      auth?: AuthClaims;
      /** Populated only after the DB-backed session check has passed. */
      counterCtx?: { counter: Counter; session: CounterSession };
    }
  }
}
