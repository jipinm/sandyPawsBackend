import type { NextFunction, Request, Response } from 'express';
import { verifyAccessToken, type AuthUser } from '../auth/accessToken.js';
import { isLatestAccessToken, invalidateUserTokens } from '../auth/tokenSessionStore.js';
import { withConnection } from '../db/pool.js';
import { AppError } from '../errors/AppError.js';

export type { AuthUser } from '../auth/accessToken.js';
declare global {
  namespace Express {
    interface Request {
      authUser?: AuthUser;
    }
  }
}

export const requireAuth = async (req: Request, _res: Response, next: NextFunction) => {
  const authorization = req.get('authorization');
  const match = authorization?.match(/^Bearer ([^\s]+)$/i);
  const token = match?.[1];
  if (!token) return next(new AppError(401, 'Authentication required', 'UNAUTHENTICATED'));

  let user: AuthUser;
  try {
    user = verifyAccessToken(token);
  } catch {
    return next(new AppError(401, 'Session expired or invalid', 'UNAUTHENTICATED'));
  }

  if (!isLatestAccessToken(user.userId, token)) {
    return next(new AppError(401, 'Session expired or invalid', 'UNAUTHENTICATED'));
  }

  try {
    const result = await withConnection((db) => db.execute(
      'SELECT IsActive FROM Users WHERE UserId=:userId LIMIT 1',
      { userId: user.userId },
    ));
    const row = (result[0] as Array<{ IsActive: number | boolean }>)[0];
    if (!row || Number(row.IsActive) !== 1) {
      invalidateUserTokens(user.userId);
      return next(new AppError(401, 'Session expired or invalid', 'UNAUTHENTICATED'));
    }
    if (!isLatestAccessToken(user.userId, token)) {
      return next(new AppError(401, 'Session expired or invalid', 'UNAUTHENTICATED'));
    }
    req.authUser = user;
    return next();
  } catch (error) {
    return next(error);
  }
};

export const requireRole = (...roles: string[]) => (req: Request, _res: Response, next: NextFunction) =>
  req.authUser
    && (req.authUser.role.toLowerCase() === 'admin'
      || roles.some((role) => role.toLowerCase() === req.authUser?.role.toLowerCase()))
    ? next()
    : next(new AppError(403, 'Insufficient permissions', 'FORBIDDEN'));
