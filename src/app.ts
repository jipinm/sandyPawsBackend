import express from 'express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import cors from 'cors';
import { authRouter } from './modules/auth/auth.routes.js';
import { dashboardRouter } from './modules/dashboard/dashboard.routes.js';
import { prebookingRouter } from './modules/prebookings/prebooking.routes.js';
import { postbookingRouter } from './modules/postbookings/postbooking.routes.js';
import { errorHandler } from './shared/middleware/errorHandler.js';
import { sendFailure, sendSuccess } from './shared/http/response.js';
import { env } from './config/env.js';

export const app = express();
app.disable('x-powered-by');
if (env.trustProxy) app.set('trust proxy', 1);
app.use(helmet());
app.use((req, res, next) => {
  const forwardedProto = req.get('x-forwarded-proto');
  const isHttps = req.secure || forwardedProto?.split(',')[0].trim().toLowerCase() === 'https';
  if (env.nodeEnv === 'production' && !isHttps) {
    res.setHeader('Cache-Control', 'no-store');
    return sendFailure(res, 426, 'HTTPS is required.');
  }
  return next();
});
app.use(cors({
  origin: (origin, callback) => callback(null, Boolean(origin && env.corsOrigins.includes(origin))),
  credentials: true,
  exposedHeaders: ['Date'],
}));
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());

app.get('/api/health', (_req, res) => sendSuccess(res, { status: 'ok' }));
app.use('/api/v1/auth', authRouter);
app.use('/api/v1/dashboard', dashboardRouter);
app.use('/api/v1/prebookings', prebookingRouter);
app.use('/api/v1/postbookings', postbookingRouter);

app.use((_req, res) => sendFailure(res, 404, 'The requested endpoint was not found.'));
app.use(errorHandler);
