import crypto from 'node:crypto';
import jwt, { type JwtPayload } from 'jsonwebtoken';
import { env } from '../../config/env.js';

export type AuthUser = {
  userId: number;
  email: string;
  role: string;
  name: string;
};

export const accessTokenLifetimeSeconds = 900;

export const createAccessToken = (user: AuthUser) => jwt.sign(
  { email: user.email, role: user.role, name: user.name },
  env.jwtSecret,
  {
    algorithm: 'HS256',
    subject: String(user.userId),
    jwtid: crypto.randomUUID(),
    issuer: env.jwtIssuer,
    audience: env.jwtAudience,
    expiresIn: accessTokenLifetimeSeconds,
  },
);

export const verifyAccessToken = (token: string): AuthUser => {
  const payload = jwt.verify(token, env.jwtSecret, {
    algorithms: ['HS256'],
    issuer: env.jwtIssuer,
    audience: env.jwtAudience,
  }) as JwtPayload;
  const userId = Number(payload.sub);
  if (
    !Number.isSafeInteger(userId)
    || userId <= 0
    || typeof payload.email !== 'string'
    || typeof payload.role !== 'string'
    || typeof payload.name !== 'string'
  ) {
    throw new Error('Invalid access-token claims');
  }
  return { userId, email: payload.email, role: payload.role, name: payload.name };
};
