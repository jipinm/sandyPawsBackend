import { describe, expect, it } from 'vitest';
import jwt, { type JwtPayload } from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { createAccessToken, verifyAccessToken } from './accessToken.js';

const user = {
  userId: 42,
  email: 'accounts@sandypaws.example',
  role: 'Accounts',
  name: 'Accounts Tester',
};

describe('access JWT', () => {
  it('issues and verifies HS256 tokens with the required claims and 900-second lifetime', () => {
    const token = createAccessToken(user);
    const completeToken = jwt.decode(token, { complete: true });
    if (!completeToken) throw new Error('The issued token could not be decoded');
    const payload = completeToken.payload as JwtPayload;

    expect(completeToken.header.alg).toBe('HS256');
    expect(payload.sub).toBe(String(user.userId));
    expect(payload.iss).toBe(env.jwtIssuer);
    expect(payload.aud).toBe(env.jwtAudience);
    expect(Number.isInteger(payload.iat)).toBe(true);
    expect(Number.isInteger(payload.exp)).toBe(true);
    expect(payload.exp! - payload.iat!).toBe(900);
    expect(verifyAccessToken(token)).toEqual(user);
  });

  it('rejects a token with an unexpected issuer', () => {
    const token = jwt.sign(
      { email: user.email, role: user.role, name: user.name },
      env.jwtSecret,
      {
        algorithm: 'HS256',
        subject: String(user.userId),
        issuer: 'unexpected-issuer',
        audience: env.jwtAudience,
        expiresIn: 900,
      },
    );

    expect(() => verifyAccessToken(token)).toThrow();
  });

  it('rejects a token with a tampered signature', () => {
    const token = createAccessToken(user);
    const [header, payload, signature] = token.split('.');
    const alteredSignature = `${signature[0] === 'a' ? 'b' : 'a'}${signature.slice(1)}`;

    expect(() => verifyAccessToken(`${header}.${payload}.${alteredSignature}`)).toThrow();
  });
});
