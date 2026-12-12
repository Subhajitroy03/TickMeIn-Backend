// Local development / long-running host only. Vercel uses api/index.ts instead.
import { app } from './app';
import { env } from './config/env';
import { logger } from './utils/logger';

app.listen(env.PORT, () => logger.info(`Tickmein backend listening on http://localhost:${env.PORT}`));
