import argon2 from 'argon2';
import jwt from 'jsonwebtoken';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { app } from './app.js';
import { env } from './config/env.js';
import { createAccessToken, type AuthUser } from './shared/auth/accessToken.js';
import {
  invalidateUserTokens,
  registerLatestTokenSession,
} from './shared/auth/tokenSessionStore.js';

const {
  mockUsers,
  mockSqlStatements,
  mockSqlParams,
  mockSqlQueries,
  mockSqlQueryParams,
  mockPromotion,
  mockFlightLookupRows,
} = vi.hoisted(() => ({
  mockUsers: new Map<number, {
    UserId: number;
    FullName: string;
    Email: string;
    PasswordHash: string;
    Role: string;
    IsActive: number;
  }>(),
  mockSqlStatements: [] as string[],
  mockSqlParams: [] as Array<Record<string, unknown>>,
  mockSqlQueries: [] as string[],
  mockSqlQueryParams: [] as Array<Record<string, unknown>>,
  mockPromotion: { direction: 'Export', exists: false },
  mockFlightLookupRows: [] as Array<Record<string, unknown>>,
}));

vi.mock('./shared/db/pool.js', () => {
  const execute = async (sql: string, params: Record<string, unknown> = {}) => {
    mockSqlStatements.push(sql);
    mockSqlParams.push(params);
    if (sql.includes('POSTBOOKING_FLIGHT_LOOKUP')) return [mockFlightLookupRows, []];
    if (sql.includes('WHERE Email=:email')) {
      const email = String(params.email).toLowerCase();
      const row = [...mockUsers.values()].find((user) => user.Email.toLowerCase() === email);
      return [row ? [row] : [], []];
    }
    if (sql.includes('WHERE UserId=:userId')) {
      const row = mockUsers.get(Number(params.userId));
      if (sql.includes('SELECT IsActive')) {
        return [row ? [{ IsActive: row.IsActive }] : [], []];
      }
      return [row ? [row] : [], []];
    }
    return [[], []];
  };
  const query = async (sql: string, params: Record<string, unknown> = {}) => {
    if (sql.includes('POSTBOOKING_FLIGHT_LOOKUP')) return execute(sql, params);
    mockSqlQueries.push(sql);
    mockSqlQueryParams.push(params);
    return [Array.from({ length: 18 }, () => []), []];
  };

  return {
    withConnection: async <T>(operation: (db: { execute: typeof execute }) => Promise<T>) =>
      operation({ execute, query }),
    withTransaction: async <T>(operation: (tx: { execute: typeof execute }) => Promise<T>) =>
      operation({
        execute: async (sql: string, params: Record<string, unknown> = {}) => {
          mockSqlStatements.push(sql);
          mockSqlParams.push(params);
          if (sql.includes('SELECT MovementDirection')) {
            return [[{ MovementDirection: mockPromotion.direction }], []];
          }
          if (sql.includes('SELECT PostBookingId FROM postbookings')) {
            return [mockPromotion.exists ? [{ PostBookingId: 88 }] : [], []];
          }
          if (sql.includes('INSERT INTO postbookings')) return [{ insertId: 88 }, []];
          if (sql.includes('fn_CaseReference')) return [[{ CaseRef: 'SP-0088' }], []];
          return [[], []];
        },
      }),
    pool: { execute, query },
  };
});

const registerTestAccessToken = (user: AuthUser) => {
  const token = createAccessToken(user);
  mockUsers.set(user.userId, {
    UserId: user.userId,
    FullName: user.name,
    Email: user.email,
    PasswordHash: 'unused-test-hash',
    Role: user.role,
    IsActive: 1,
  });
  registerLatestTokenSession(user, token);
  return token;
};

const createTestLogin = async () => {
  const password = 'TestPassword12';
  const user = {
    userId: 42,
    email: 'accounts@example.test',
    role: 'Accounts',
    name: 'Accounts Tester',
  };
  mockUsers.set(user.userId, {
    UserId: user.userId,
    FullName: user.name,
    Email: user.email,
    PasswordHash: await argon2.hash(password),
    Role: user.role,
    IsActive: 1,
  });
  const response = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: user.email, password }),
  });
  const body = await response.json();
  return {
    user,
    response,
    body,
    cookie: response.headers.get('set-cookie')?.split(';', 1)[0],
  };
};

let server: Server;
let baseUrl = '';

beforeAll(async () => {
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
});

afterEach(() => {
  invalidateUserTokens(7);
  invalidateUserTokens(42);
  mockUsers.clear();
  mockSqlStatements.length = 0;
  mockSqlParams.length = 0;
  mockSqlQueries.length = 0;
  mockSqlQueryParams.length = 0;
  mockPromotion.direction = 'Export';
  mockPromotion.exists = false;
  mockFlightLookupRows.length = 0;
});

describe('API authentication and response envelope', () => {
  it('creates a Pending Review intake handoff only when an Export Pre-Booking is promoted', async () => {
    const accessToken = registerTestAccessToken({
      userId: 7,
      email: 'prebooking@sandypaws.example',
      role: 'PreBooking',
      name: 'Pre-Booking Tester',
    });
    const response = await fetch(`${baseUrl}/api/v1/prebookings/17/promote`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body.responseData).toMatchObject({
      preBookingId: 17,
      postBookingId: 88,
      caseRef: 'SP-0088',
    });
    expect(mockSqlStatements.some((sql) =>
      sql.includes("VALUES (:postBookingId,'Intake review','PostBooking')"))).toBe(true);

    mockPromotion.direction = 'Import';
    const importResponse = await fetch(`${baseUrl}/api/v1/prebookings/18/promote`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    expect(importResponse.status).toBe(409);
  });

  it('applies the Accounts prerequisite gate in the backend worklist query', async () => {
    const accessToken = registerTestAccessToken({
      userId: 7,
      email: 'accounts@sandypaws.example',
      role: 'Accounts',
      name: 'Accounts Tester',
    });
    const response = await fetch(`${baseUrl}/api/v1/postbookings?department=Accounts`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    expect(response.status).toBe(200);
    expect(mockSqlQueryParams.at(-1)).toEqual({ department: 'Accounts' });
    expect(mockSqlQueries.at(-1)).toContain("pb.WorkflowStatus='AwaitingDownPayment'");
    expect(mockSqlQueries.at(-1)).not.toContain("pb.WorkflowStatus='PendingReview'");
    expect(mockSqlQueries.at(-1)).toContain("visit.ClientConfirmationStatus='Confirmed'");
    expect(mockSqlQueries.at(-1)).toContain('payment.AmountMinor');
  });

  it('excludes Pending Review intake from the Post-Booking worklist', async () => {
    const accessToken = registerTestAccessToken({
      userId: 7,
      email: 'operations@sandypaws.example',
      role: 'Operations',
      name: 'Operations Tester',
    });
    const response = await fetch(`${baseUrl}/api/v1/postbookings?department=Post-Booking`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    expect(response.status).toBe(200);
    expect(mockSqlQueryParams.at(-1)).toEqual({ department: 'Post-Booking' });
    expect(mockSqlQueries.at(-1)).not.toContain("pb.WorkflowStatus='PendingReview'");
    expect(mockSqlQueries.at(-1)).toContain("pb.WorkflowStatus='OperationsActive'");
  });

  it('wraps public health data in the standard success envelope', async () => {
    const response = await fetch(`${baseUrl}/api/health`);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      status: 'success',
      responseCode: '000',
      responseMessage: expect.any(String),
      responseData: { status: 'ok' },
    });

  });

  it('looks up existing journey legs from MariaDB using normalized parameter values', async () => {
    mockFlightLookupRows.push(
      {
        JourneyId: 55,
        DestinationCountryCode: 'GB',
        DestinationCity: 'London',
        DestinationTimeZone: 'Europe/London',
        OriginAirportCode: 'DXB',
        FinalDestinationAirportCode: 'LHR',
        AirWaybillNumber: '000-12345675',
        PassengerTicketNumber: null,
        FlightLegId: 81,
        LegNumber: 1,
        LastLegNumber: 2,
        CarrierName: 'Test Cargo',
        FlightNumber: 'SP101',
        DepartureAirportCode: 'DXB',
        ArrivalAirportCode: 'CDG',
        ScheduledDepartureAt: '2027-01-01T06:00:00.000Z',
        ScheduledArrivalAt: '2027-01-01T10:30:00.000Z',
      },
      {
        JourneyId: 55,
        DestinationCountryCode: 'GB',
        DestinationCity: 'London',
        DestinationTimeZone: 'Europe/London',
        OriginAirportCode: 'DXB',
        FinalDestinationAirportCode: 'LHR',
        AirWaybillNumber: '000-12345675',
        PassengerTicketNumber: null,
        FlightLegId: 82,
        LegNumber: 2,
        LastLegNumber: 2,
        CarrierName: 'Test Cargo',
        FlightNumber: 'SP202',
        DepartureAirportCode: 'CDG',
        ArrivalAirportCode: 'LHR',
        ScheduledDepartureAt: '2027-01-01T13:05:00.000Z',
        ScheduledArrivalAt: '2027-01-01T13:30:00.000Z',
      },
    );
    const accessToken = registerTestAccessToken({
      userId: 7,
      email: 'operations@sandypaws.example',
      role: 'Operations',
      name: 'Operations Tester',
    });

    const response = await fetch(
      `${baseUrl}/api/v1/postbookings/flights?mode=cargo&reference=000-12345675&origin=DXB&destination=LHR&departureDate=2027-01-01`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.responseData.items).toHaveLength(1);
    expect(body.responseData.items[0].legs).toHaveLength(2);
    expect(body.responseData.items[0].legs[0].departureTimeZone).toBe('Asia/Dubai');
    expect(body.responseData.items[0].legs[1].arrivalTimeZone).toBe('Europe/London');
    const lookupIndex = mockSqlStatements.findIndex((sql) => sql.includes('POSTBOOKING_FLIGHT_LOOKUP'));
    expect(lookupIndex).toBeGreaterThanOrEqual(0);
    expect(mockSqlParams[lookupIndex]).toEqual({
      mode: 'cargo',
      reference: '00012345675',
      origin: 'DXB',
      destination: 'LHR',
      departureDate: '2027-01-01',
    });
    expect(mockSqlStatements[lookupIndex]).not.toContain('000-12345675');
  });

  it('rejects malformed flight lookup filters before SQL access', async () => {
    const accessToken = registerTestAccessToken({
      userId: 7,
      email: 'operations@sandypaws.example',
      role: 'Operations',
      name: 'Operations Tester',
    });
    const response = await fetch(
      `${baseUrl}/api/v1/postbookings/flights?mode=land&reference=SP101`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );

    expect(response.status).toBe(422);
    expect(mockSqlStatements.some((statement) => statement.includes('POSTBOOKING_FLIGHT_LOOKUP'))).toBe(false);
  });

  it('allows only configured CORS origins and includes credentials support', async () => {
    const originalOrigins = env.corsOrigins;
    env.corsOrigins = ['https://frontend.example.test'];
    try {
      const allowed = await fetch(`${baseUrl}/api/health`, {
        headers: { Origin: 'https://frontend.example.test' },
      });
      expect(allowed.headers.get('access-control-allow-origin')).toBe('https://frontend.example.test');
      expect(allowed.headers.get('access-control-allow-credentials')).toBe('true');
      expect(allowed.headers.get('access-control-expose-headers')).toContain('Date');

      const denied = await fetch(`${baseUrl}/api/health`, {
        headers: { Origin: 'https://unlisted.example.test' },
      });
      expect(denied.headers.get('access-control-allow-origin')).toBeNull();
    } finally {
      env.corsOrigins = originalOrigins;
    }
  });

  it('rejects untrusted browser origins on cookie-based auth endpoints but allows clients without Origin', async () => {
    const originalOrigins = env.corsOrigins;
    env.corsOrigins = ['https://frontend.example.test'];
    try {
      const denied = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Origin: 'https://unlisted.example.test' },
      });
      expect(denied.status).toBe(403);

      const allowed = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Origin: 'https://frontend.example.test' },
      });
      expect(allowed.status).toBe(401);

      const sameOrigin = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Origin: baseUrl },
      });
      expect(sameOrigin.status).toBe(401);

      const deniedLogout = await fetch(`${baseUrl}/api/v1/auth/logout`, {
        method: 'POST',
        headers: { Origin: 'https://unlisted.example.test' },
      });
      expect(deniedLogout.status).toBe(403);

      const noOrigin = await fetch(`${baseUrl}/api/v1/auth/refresh`, { method: 'POST' });
      expect(noOrigin.status).toBe(401);
    } finally {
      env.corsOrigins = originalOrigins;
    }
  });

  it('returns a standardized 401 when refresh is requested without a session', async () => {
    const response = await fetch(`${baseUrl}/api/v1/auth/refresh`, { method: 'POST' });
    const body = await response.json();

    expect(response.status).toBe(401);
    expect(body).toMatchObject({
      status: 'failed',
      responseCode: '102',
      responseMessage: 'Session expired or invalid',
      responseData: '',
    });
  });

  it('returns a standard 401 for a protected request without a bearer token', async () => {
    const response = await fetch(`${baseUrl}/api/v1/auth/me`);
    const body = await response.json();

    expect(response.status).toBe(401);
    expect(body).toMatchObject({
      status: 'failed',
      responseCode: '102',
      responseMessage: 'Authentication required',
      responseData: '',
    });
  });

  it.each(['Bearer', 'Bearer token with-spaces', 'Basic abc'])(
    'rejects malformed Authorization header %s',
    async (authorization) => {
      const response = await fetch(`${baseUrl}/api/v1/auth/me`, {
        headers: { Authorization: authorization },
      });
      expect(response.status).toBe(401);
    },
  );

  it('returns a standard 401 for a tampered bearer token', async () => {
    const accessToken = registerTestAccessToken({
      userId: 7,
      email: 'read-only-test@sandypaws.example',
      role: 'Supervisor',
      name: 'Read-only API test',
    });
    const [header, payload, signature] = accessToken.split('.');
    const alteredSignature = `${signature[0] === 'a' ? 'b' : 'a'}${signature.slice(1)}`;
    const response = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${header}.${payload}.${alteredSignature}` },
    });
    const body = await response.json();

    expect(response.status).toBe(401);
    expect(body.responseCode).toBe('102');
  });

  it('rejects an expired token even when it is the registered latest token', async () => {
    const user: AuthUser = {
      userId: 7,
      email: 'read-only-test@sandypaws.example',
      role: 'Supervisor',
      name: 'Read-only API test',
    };
    const expiredToken = jwt.sign(
      { email: user.email, role: user.role, name: user.name },
      env.jwtSecret,
      {
        algorithm: 'HS256',
        subject: String(user.userId),
        issuer: env.jwtIssuer,
        audience: env.jwtAudience,
        expiresIn: -1,
      },
    );
    mockUsers.set(user.userId, {
      UserId: user.userId,
      FullName: user.name,
      Email: user.email,
      PasswordHash: 'unused-test-hash',
      Role: user.role,
      IsActive: 1,
    });
    registerLatestTokenSession(user, expiredToken);

    const response = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${expiredToken}` },
    });
    expect(response.status).toBe(401);
  });

  it('rejects a correctly signed token with the wrong issuer', async () => {
    const user: AuthUser = {
      userId: 7,
      email: 'read-only-test@sandypaws.example',
      role: 'Supervisor',
      name: 'Read-only API test',
    };
    const invalidToken = jwt.sign(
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
    mockUsers.set(user.userId, {
      UserId: user.userId,
      FullName: user.name,
      Email: user.email,
      PasswordHash: 'unused-test-hash',
      Role: user.role,
      IsActive: 1,
    });
    registerLatestTokenSession(user, invalidToken);

    const response = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${invalidToken}` },
    });
    expect(response.status).toBe(401);
  });

  it('rejects invalid Pre-Booking payloads before database access', async () => {
    const accessToken = registerTestAccessToken({
      userId: 7,
      email: 'read-only-test@sandypaws.example',
      role: 'Supervisor',
      name: 'Read-only API test',
    });
    const response = await fetch(`${baseUrl}/api/v1/prebookings`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    const body = await response.json();

    expect(response.status).toBe(422);
    expect(body).toMatchObject({
      status: 'failed',
      responseCode: '106',
      responseMessage: 'Validation failed',
      responseData: '',
    });
  });

  it('rejects invalid payment and document payloads before database access', async () => {
    const accessToken = registerTestAccessToken({
      userId: 7,
      email: 'accounts-test@sandypaws.example',
      role: 'Operations',
      name: 'Accounts API test',
    });
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    };
    const paymentRequest = await fetch(`${baseUrl}/api/v1/postbookings/1/record-payment-request`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        plan: 'unknown',
        totalAmountMinor: 100000,
        depositAmountMinor: 0,
        requestChannel: 'Email',
      }),
    });
    const documentRequest = await fetch(`${baseUrl}/api/v1/postbookings/1/documents`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        documents: {
          requestChannel: 'Email',
          passport: 'Fax',
          pets: [],
        },
      }),
    });

    expect(paymentRequest.status).toBe(422);
    expect(documentRequest.status).toBe(422);
    expect(mockSqlStatements.every((statement) => !/postbookings|postbookingtasks/i.test(statement))).toBe(true);
  });

  it('returns a standardized 400 for malformed JSON instead of an internal error', async () => {
    const response = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{',
    });
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body).toMatchObject({
      status: 'failed',
      responseCode: '101',
      responseMessage: 'Malformed JSON request body',
      responseData: '',
    });
  });

  it('rejects request bodies over the configured 1 MiB limit with a standard 413', async () => {
    const response = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: ' '.repeat(1024 * 1024 + 1),
    });
    const body = await response.json();

    expect(response.status).toBe(413);
    expect(body).toMatchObject({
      status: 'failed',
      responseCode: '109',
      responseMessage: 'Request body exceeds the 1 MiB limit',
      responseData: '',
    });
  });

  it('denies an Operations employee payment confirmation before touching SQL', async () => {
    const accessToken = registerTestAccessToken({
      userId: 7,
      email: 'operations@sandypaws.example',
      role: 'Operations',
      name: 'Operations Tester',
    });
    const response = await fetch(`${baseUrl}/api/v1/postbookings/1/confirm-down-payment`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const body = await response.json();

    expect(response.status).toBe(403);
    expect(body).toMatchObject({
      status: 'failed',
      responseCode: '103',
      responseData: '',
    });
  });

  it('rejects an intake cancellation without a non-empty reason before Post-Booking SQL', async () => {
    const accessToken = registerTestAccessToken({
      userId: 7,
      email: 'operations@sandypaws.example',
      role: 'Operations',
      name: 'Operations Tester',
    });
    const response = await fetch(`${baseUrl}/api/v1/postbookings/1/cancel-intake`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: '   ' }),
    });

    expect(response.status).toBe(422);
    expect(mockSqlStatements.every((statement) => !/postbookings|postbookingtasks/i.test(statement))).toBe(true);
  });

  it('allows only Operations or Admin to record a payment request before Post-Booking SQL', async () => {
    const accessToken = registerTestAccessToken({
      userId: 7,
      email: 'operations@sandypaws.example',
      role: 'Accounts',
      name: 'Operations Tester',
    });
    const response = await fetch(`${baseUrl}/api/v1/postbookings/1/record-payment-request`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const body = await response.json();

    expect(response.status).toBe(403);
    expect(body.responseCode).toBe('103');
    expect(mockSqlStatements.every((statement) => !/postbookings|postbookingtasks/i.test(statement))).toBe(true);
  });

  it('keeps email/password login and rotates tokens without SQL token-table access', async () => {
    const login = await createTestLogin();
    expect(login.response.status).toBe(200);
    expect(login.response.headers.get('Cache-Control')).toContain('no-store');
    expect(mockSqlStatements.some((sql) => sql.includes('FROM users WHERE Email=:email'))).toBe(true);
    expect(login.body.responseData).toMatchObject({
      token_type: 'Bearer',
      expires_in: 900,
      user: { email: login.user.email },
    });
    expect(login.cookie).toMatch(/^refresh_token=/);

    const initialAccessToken = login.body.responseData.access_token as string;
    const initialMe = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${initialAccessToken}` },
    });
    expect(initialMe.status).toBe(200);

    const secondLogin = await createTestLogin();
    const supersededLogin = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${initialAccessToken}` },
    });
    expect(supersededLogin.status).toBe(401);
    const currentLoginToken = secondLogin.body.responseData.access_token as string;

    const refresh = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: 'POST',
      headers: { Cookie: secondLogin.cookie! },
    });
    const refreshBody = await refresh.json();
    const rotatedCookie = refresh.headers.get('set-cookie')?.split(';', 1)[0];
    const refreshedAccessToken = refreshBody.responseData.access_token as string;
    expect(refresh.status).toBe(200);
    expect(refreshBody.responseData.expires_in).toBe(900);
    expect(rotatedCookie).toMatch(/^refresh_token=/);

    const staleAccess = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${currentLoginToken}` },
    });
    expect(staleAccess.status).toBe(401);

    const staleRefresh = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: 'POST',
      headers: { Cookie: secondLogin.cookie! },
    });
    expect(staleRefresh.status).toBe(401);

    const refreshedMe = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${refreshedAccessToken}` },
    });
    expect(refreshedMe.status).toBe(200);

    const logout = await fetch(`${baseUrl}/api/v1/auth/logout`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${refreshedAccessToken}`,
        Cookie: rotatedCookie!,
      },
    });
    expect(logout.status).toBe(200);

    const afterLogout = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${refreshedAccessToken}` },
    });
    expect(afterLogout.status).toBe(401);
    expect(mockSqlStatements.every((sql) => !/RefreshSessions|refresh_sessions/i.test(sql))).toBe(true);
  });

  it('sets strict secure refresh-cookie attributes and clears the cookie on logout', async () => {
    const originalCookieSecure = env.cookieSecure;
    env.cookieSecure = true;
    try {
      const login = await createTestLogin();
      const cookie = login.response.headers.get('set-cookie') ?? '';
      expect(cookie).toContain('HttpOnly');
      expect(cookie).toContain('Secure');
      expect(cookie).toContain('SameSite=Strict');
      expect(cookie).toContain('Path=/api/v1/auth');

      const accessToken = login.body.responseData.access_token as string;
      const logout = await fetch(`${baseUrl}/api/v1/auth/logout`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Cookie: login.cookie!,
        },
      });
      expect(logout.status).toBe(200);
      const clearedCookie = logout.headers.get('set-cookie') ?? '';
      expect(clearedCookie).toContain('refresh_token=;');
      expect(clearedCookie).toContain('Secure');
      expect(clearedCookie).toContain('HttpOnly');
      expect(clearedCookie).toContain('SameSite=Strict');
      expect(clearedCookie).toContain('Path=/api/v1/auth');
    } finally {
      env.cookieSecure = originalCookieSecure;
    }
  });

  it('uses the same 401/code 101 failure for unknown, disabled, wrong-password, and non-Argon2 hashes', async () => {
    const password = 'TestPassword12';
    const argonHash = await argon2.hash(password);
    mockUsers.set(42, {
      UserId: 42,
      FullName: 'Accounts Tester',
      Email: 'accounts@example.test',
      PasswordHash: argonHash,
      Role: 'Accounts',
      IsActive: 1,
    });
    mockUsers.set(43, {
      UserId: 43,
      FullName: 'Disabled Tester',
      Email: 'disabled@example.test',
      PasswordHash: argonHash,
      Role: 'Accounts',
      IsActive: 0,
    });
    mockUsers.set(44, {
      UserId: 44,
      FullName: 'Legacy Tester',
      Email: 'legacy@example.test',
      PasswordHash: 'not-an-argon2-hash',
      Role: 'Accounts',
      IsActive: 1,
    });

    const attempts = [
      { email: 'unknown@example.test', password },
      { email: 'disabled@example.test', password },
      { email: 'accounts@example.test', password: 'incorrect-password' },
      { email: 'legacy@example.test', password },
    ];
    const results = [];
    for (const credentials of attempts) {
      const response = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(credentials),
      });
      results.push({ response, body: await response.json() });
    }

    for (const { response, body } of results) {
      expect(response.status).toBe(401);
      expect(response.headers.get('Cache-Control')).toContain('no-store');
      expect(response.headers.get('set-cookie')).toBeNull();
      expect(body).toMatchObject({
        status: 'failed',
        responseCode: '101',
        responseMessage: 'Invalid email or password',
        responseData: '',
      });
    }
    expect(mockSqlStatements.some((sql) => /UPDATE users SET PasswordHash/i.test(sql))).toBe(false);
  });

  it('invalidates the latest token when an account is deactivated', async () => {
    const login = await createTestLogin();
    const accessToken = login.body.responseData.access_token as string;
    mockUsers.get(login.user.userId)!.IsActive = 0;

    const deactivatedRequest = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    expect(deactivatedRequest.status).toBe(401);

    mockUsers.get(login.user.userId)!.IsActive = 1;
    const reactivatedRequest = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    expect(reactivatedRequest.status).toBe(401);
  });

  it('returns standardized validation and rate-limit failures without caching login responses', async () => {
    const responses = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      responses.push(await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'not-an-email', password: 'must-not-be-logged' }),
      }));
    }

    const validationResponse = responses.find((response) => response.status === 422);
    expect(validationResponse?.headers.get('Cache-Control')).toContain('no-store');
    const validationBody = await validationResponse!.json();
    expect(validationBody).toMatchObject({
      status: 'failed',
      responseCode: '106',
      responseMessage: 'Validation failed',
      responseData: '',
    });
    const limitedResponse = responses.find((response) => response.status === 429);
    expect(limitedResponse).toBeDefined();
    const limitedBody = await limitedResponse!.json();
    expect(limitedBody).toMatchObject({
      status: 'failed',
      responseCode: '107',
      responseData: '',
    });
  });
});
