import dotenv from 'dotenv';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const backendRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
dotenv.config({
  path: [
    resolve(backendRoot, '.env'),
    resolve(backendRoot, '..', '.env'),
    resolve(process.cwd(), '.env'),
  ],
});

const required = (name: string, fallback?: string) => {
  const value = process.env[name] ?? fallback;
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
};

const jwtSecretBase64 = required('JWT_SECRET');
const jwtSecret = Buffer.from(jwtSecretBase64, 'base64');
if (
  jwtSecret.length !== 32
  || jwtSecret.toString('base64').replace(/=+$/, '') !== jwtSecretBase64.replace(/=+$/, '')
) {
  throw new Error('JWT_SECRET must be a base64-encoded random 32-byte key');
}

const configuredCorsOrigins = process.env.CORS_ORIGINS
  ?? (process.env.NODE_ENV === 'production'
    ? ''
    : 'http://localhost:5173,http://127.0.0.1:5173');
const corsOrigins = [...new Set(
  configuredCorsOrigins
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
)];
if (corsOrigins.some((origin) => {
  try {
    const url = new URL(origin);
    return !['http:', 'https:'].includes(url.protocol) || url.origin !== origin;
  } catch {
    return true;
  }
})) {
  throw new Error('CORS_ORIGINS must be comma-separated HTTP(S) origins without paths or trailing slashes');
}

export const env = {
  port: Number(process.env.PORT ?? 4000),
  nodeEnv: process.env.NODE_ENV ?? 'development',
  trustProxy: process.env.TRUST_PROXY === 'true',
  corsOrigins,
  httpsKeyPath: process.env.HTTPS_KEY_PATH || undefined,
  httpsCertPath: process.env.HTTPS_CERT_PATH || undefined,
  db: {
    server: required('DB_SERVER', 'localhost'),
    port: process.env.DB_PORT ? Number(process.env.DB_PORT) : 3306,
    database: required('DB_DATABASE', 'sandypawscrm'),
    user: required('DB_USER'),
    password: required('DB_PASSWORD'),
  },
  jwtSecret,
  jwtIssuer: process.env.JWT_ISSUER ?? 'sandypaws-crm',
  jwtAudience: process.env.JWT_AUDIENCE ?? 'sandypaws-crm-api',
  cookieSecure: process.env.COOKIE_SECURE === 'true',
};
