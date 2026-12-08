import crypto from 'node:crypto';
import type { AuthUser } from './accessToken.js';

type TokenSession = {
  accessTokenHash: string;
  refreshTokenHash?: string;
  refreshExpiresAt?: number;
};

const sessionsByUser = new Map<number, TokenSession>();
const userByRefreshTokenHash = new Map<string, number>();

const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

const hashesMatch = (left: string, right: string) => {
  const leftBuffer = Buffer.from(left, 'hex');
  const rightBuffer = Buffer.from(right, 'hex');
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
};

export const registerLatestTokenSession = (
  user: AuthUser,
  accessToken: string,
  refreshToken?: string,
  refreshExpiresAt?: number,
) => {
  invalidateUserTokens(user.userId);
  const refreshTokenHash = refreshToken ? hashToken(refreshToken) : undefined;
  sessionsByUser.set(user.userId, {
    accessTokenHash: hashToken(accessToken),
    refreshTokenHash,
    refreshExpiresAt,
  });
  if (refreshTokenHash) userByRefreshTokenHash.set(refreshTokenHash, user.userId);
};

export const isLatestAccessToken = (userId: number, accessToken: string) => {
  const session = sessionsByUser.get(userId);
  return Boolean(session && hashesMatch(session.accessTokenHash, hashToken(accessToken)));
};

export const getUserIdForRefreshToken = (refreshToken: string) => {
  const refreshTokenHash = hashToken(refreshToken);
  const userId = userByRefreshTokenHash.get(refreshTokenHash);
  if (userId === undefined) return undefined;

  const session = sessionsByUser.get(userId);
  if (!session?.refreshTokenHash || !hashesMatch(session.refreshTokenHash, refreshTokenHash)) {
    userByRefreshTokenHash.delete(refreshTokenHash);
    return undefined;
  }
  if (!session.refreshExpiresAt || session.refreshExpiresAt <= Date.now()) {
    invalidateUserTokens(userId);
    return undefined;
  }
  return userId;
};

export const rotateLatestTokenSession = (
  oldRefreshToken: string,
  user: AuthUser,
  accessToken: string,
  newRefreshToken: string,
  refreshExpiresAt: number,
) => {
  const userId = getUserIdForRefreshToken(oldRefreshToken);
  if (userId !== user.userId) return false;
  registerLatestTokenSession(user, accessToken, newRefreshToken, refreshExpiresAt);
  return true;
};

export const invalidateSessionByRefreshToken = (refreshToken: string) => {
  const userId = userByRefreshTokenHash.get(hashToken(refreshToken));
  if (userId === undefined) return false;
  invalidateUserTokens(userId);
  return true;
};

export const invalidateUserTokens = (userId: number) => {
  const session = sessionsByUser.get(userId);
  if (session?.refreshTokenHash) userByRefreshTokenHash.delete(session.refreshTokenHash);
  sessionsByUser.delete(userId);
};
