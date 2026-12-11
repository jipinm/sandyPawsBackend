import { Router, type NextFunction, type Request, type Response } from 'express';
import z from 'zod';
import argon2 from 'argon2';
import bcrypt from 'bcryptjs';
import { env } from '../../config/env.js';
import { withConnection } from '../../shared/db/pool.js';
import { AppError } from '../../shared/errors/AppError.js';
import { requireAuth, type AuthUser } from '../../shared/middleware/auth.js';
import { clearLoginRateLimit, loginRateLimit } from '../../shared/middleware/loginRateLimit.js';
import { sendSuccess } from '../../shared/http/response.js';
import { sendFailure } from '../../shared/http/response.js';
import {
  accessTokenLifetimeSeconds,
  createAccessToken,
  verifyAccessToken,
} from '../../shared/auth/accessToken.js';
import crypto from 'node:crypto';
import {
  getUserIdForRefreshToken,
  invalidateSessionByRefreshToken,
  invalidateUserTokens,
  isLatestAccessToken,
  registerLatestTokenSession,
  rotateLatestTokenSession,
} from '../../shared/auth/tokenSessionStore.js';

const loginSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(255),
});

export const authRouter = Router();

const refreshLifetimeSeconds = 30 * 24 * 60 * 60;
const refreshCookieName = 'refresh_token';
const randomRefreshToken = () => crypto.randomBytes(48).toString('base64url');
const refreshCookieOptions = () => ({
  httpOnly: true,
  secure: env.cookieSecure || env.nodeEnv === 'production',
  sameSite: 'strict' as const,
  path: '/api/v1/auth',
  maxAge: refreshLifetimeSeconds * 1000,
});
const requireTrustedOrigin = (req: Request, _res: Response, next: NextFunction) => {
  const origin = req.get('origin');
  if (!origin || env.corsOrigins.includes(origin)) return next();
  return next(new AppError(403, 'Request origin is not allowed', 'FORBIDDEN'));
};

authRouter.post('/login', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
}, loginRateLimit, async (req, res, next) => {
  try {
    const input = loginSchema.parse(req.body);
    const result = await withConnection(async (db) => db.execute(
      'SELECT UserId,FullName,Email,PasswordHash,`Role`,IsActive FROM Users WHERE Email=:email LIMIT 1',
      { email: input.email },
    ));
    const row = (result[0] as Array<{
      UserId: number;
      FullName: string;
      Email: string;
      PasswordHash: string;
      Role: string;
      IsActive: number | boolean;
    }>)[0];
    if (!row || Number(row.IsActive) !== 1) {
      await argon2.hash(input.password);
      throw new AppError(401, 'Invalid email or password', 'INVALID_CREDENTIALS');
    }
    let passwordMatches = false;
    if (String(row.PasswordHash).startsWith('$argon2')) {
      passwordMatches = await argon2.verify(row.PasswordHash, input.password);
    } else {
      passwordMatches = await bcrypt.compare(input.password, row.PasswordHash);
      if (passwordMatches) {
        const passwordHash = await argon2.hash(input.password);
        await withConnection(async (db) => db.execute(
          'UPDATE Users SET PasswordHash=:passwordHash WHERE UserId=:userId',
          { userId: row.UserId, passwordHash },
        ));
      }
    }
    if (!passwordMatches) {
      throw new AppError(401, 'Invalid email or password', 'INVALID_CREDENTIALS');
    }
    const user: AuthUser = { userId: row.UserId, email: row.Email, role: row.Role, name: row.FullName };
    const accessToken = createAccessToken(user);
    const refreshToken = randomRefreshToken();
    registerLatestTokenSession(
      user,
      accessToken,
      refreshToken,
      Date.now() + refreshLifetimeSeconds * 1000,
    );
    clearLoginRateLimit(req);
    res.cookie(refreshCookieName, refreshToken, refreshCookieOptions());
    return sendSuccess(res, {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: accessTokenLifetimeSeconds,
      user,
    }, 200, 'Signed in successfully');
  } catch (error) {
    next(error);
  }
});

authRouter.get('/me', requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  return sendSuccess(res, { user: req.authUser! });
});

authRouter.post('/refresh', requireTrustedOrigin, async (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  const rawToken = req.cookies?.[refreshCookieName];
  if (!rawToken || typeof rawToken !== 'string') {
    return sendFailure(res, 401, 'Session expired or invalid');
  }
  try {
    const userId = getUserIdForRefreshToken(rawToken);
    if (userId === undefined) return sendFailure(res, 401, 'Session expired or invalid');

    const result = await withConnection((db) => db.execute(
      'SELECT UserId,FullName,Email,`Role`,IsActive FROM Users WHERE UserId=:userId LIMIT 1',
      { userId },
    ));
    const row = (result[0] as Array<{
      UserId: number;
      FullName: string;
      Email: string;
      Role: string;
      IsActive: number | boolean;
    }>)[0];
    if (!row || Number(row.IsActive) !== 1) {
      invalidateUserTokens(userId);
      return sendFailure(res, 401, 'Session expired or invalid');
    }

    const user: AuthUser = {
      userId: row.UserId,
      email: row.Email,
      role: row.Role,
      name: row.FullName,
    };
    const accessToken = createAccessToken(user);
    const refreshToken = randomRefreshToken();
    if (!rotateLatestTokenSession(
      rawToken,
      user,
      accessToken,
      refreshToken,
      Date.now() + refreshLifetimeSeconds * 1000,
    )) {
      return sendFailure(res, 401, 'Session expired or invalid');
    }
    res.cookie(refreshCookieName, refreshToken, refreshCookieOptions());
    return sendSuccess(res, {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: accessTokenLifetimeSeconds,
      user,
    }, 200, 'Access token renewed');
  } catch (error) {
    return next(error);
  }
});

authRouter.post('/logout', requireTrustedOrigin, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const rawToken = req.cookies?.[refreshCookieName];
  if (typeof rawToken === 'string') invalidateSessionByRefreshToken(rawToken);

  const match = req.get('authorization')?.match(/^Bearer ([^\s]+)$/i);
  if (match?.[1]) {
    try {
      const user = verifyAccessToken(match[1]);
      if (isLatestAccessToken(user.userId, match[1])) invalidateUserTokens(user.userId);
    } catch {
      // Logout remains idempotent when the access token has expired or is malformed.
    }
  }
  res.clearCookie(refreshCookieName, {
    httpOnly: true,
    secure: env.cookieSecure || env.nodeEnv === 'production',
    sameSite: 'strict',
    path: '/api/v1/auth',
  });
  return sendSuccess(res, {}, 200, 'Signed out on this device');
});
