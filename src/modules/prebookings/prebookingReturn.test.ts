import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAccessToken } from '../../shared/auth/accessToken.js';
import { invalidateUserTokens, registerLatestTokenSession } from '../../shared/auth/tokenSessionStore.js';

type QueryCall = { sql: string; params: Record<string, unknown> | undefined };
let executed: QueryCall[] = [];
let mockState = {
  recordExists: true,
  caseStatus: 'Cancelled',
  workflowStatus: 'PendingReview',
  travelMode: 'ManifestCargo',
  journeyCount: 0,
  existingPetIds: [11, 12],
  petInUse: false,
  existingVaccines: [{ PetVaccinationId: 101, VaccineName: 'Rabies' }],
  pendingIntakeTaskExists: false,
  insertedPetId: 99,
};

vi.mock('../../shared/db/pool.js', () => {
  const runSql = async (sql: string, params?: Record<string, unknown>) => {
    executed.push({ sql, params });
    if (/SELECT IsActive FROM users/i.test(sql)) {
      return [[{ IsActive: 1 }], []];
    }
    if (/JOIN postbookings pb ON pb\.PreBookingId=p\.PreBookingId/i.test(sql) && /FOR UPDATE/i.test(sql)) {
      return [mockState.recordExists ? [{
        PreBookingId: 42,
        ClientId: 7,
        TravelMode: mockState.travelMode,
        PostBookingId: 55,
        CaseStatus: mockState.caseStatus,
        WorkflowStatus: mockState.workflowStatus,
        CaseRef: 'PB-0055',
      }] : [], []];
    }
    if (/SELECT COUNT\(\*\) AS JourneyCount FROM exportjourneys/i.test(sql)) {
      return [[{ JourneyCount: mockState.journeyCount }], []];
    }
    if (/SELECT PetId FROM pets WHERE PreBookingId=/i.test(sql)) {
      return [mockState.existingPetIds.map((PetId) => ({ PetId })), []];
    }
    if (/SELECT JourneyPetId FROM journeypets/i.test(sql)) {
      return [mockState.petInUse ? [{ JourneyPetId: 1 }] : [], []];
    }
    if (/SELECT MoccaeVisitPetId FROM moccaevisitpets/i.test(sql)) {
      return [[], []];
    }
    if (/INSERT INTO pets/i.test(sql)) {
      return [{ insertId: mockState.insertedPetId, affectedRows: 1 }, []];
    }
    if (/FROM petvaccinations pv/i.test(sql)) {
      return [mockState.existingVaccines, []];
    }
    if (/UPDATE postbookings/i.test(sql) && /PreviousCancellationReason=CancellationReason/i.test(sql)) {
      return [{ affectedRows: 1 }, []];
    }
    if (/SELECT TaskId FROM postbookingtasks/i.test(sql)) {
      return [mockState.pendingIntakeTaskExists ? [{ TaskId: 500 }] : [], []];
    }
    return [{ affectedRows: 1, insertId: 1 }, []];
  };

  const mockConnection = { execute: runSql, query: runSql };
  return {
    sql: {},
    pool: { execute: runSql, query: runSql, end: async () => undefined },
    withConnection: async <T>(fn: (db: typeof mockConnection) => Promise<T>) => fn(mockConnection),
    withTransaction: async <T>(fn: (tx: typeof mockConnection) => Promise<T>) => fn(mockConnection),
  };
});

import { app } from '../../app.js';

const testUser = {
  userId: 9,
  email: 'ops@sandypaws.test',
  role: 'Operations',
  name: 'Ops Tester',
};

const validBody = () => ({
  client: {
    name: 'Maya Chen Updated',
    phone: '+971501234567',
    email: 'maya.updated@example.com',
    address: 'Unit 4, Marina Tower, Dubai, Dubai, 00000, United Arab Emirates',
    addressLine1: 'Unit 4',
    addressLine2: 'Marina Tower',
    city: 'Dubai',
    region: 'Dubai',
    postalCode: '00000',
    countryCode: 'ae',
  },
  movementDirection: 'Export',
  travelMode: 'InCabin',
  travelPreferences: 'Morning flight preferred',
  pets: [
    {
      petId: 11,
      petName: 'Luna',
      petType: 'dog',
      breedId: 1,
      vaccines: [{ name: 'Rabies', status: 'Completed' }, { name: 'DHPP', status: 'Pending' }],
    },
    {
      petName: 'New Cat',
      petType: 'cat',
      breedId: null,
      vaccines: [{ name: 'FVRCP', status: 'Completed' }],
    },
  ],
});

describe('PUT /api/v1/prebookings/:preBookingId/return (Step 3)', () => {
  let server: Server;
  let baseUrl = '';
  let token = '';

  beforeAll(async () => {
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    token = createAccessToken(testUser);
    registerLatestTokenSession(testUser, token);
  });

  afterAll(async () => {
    invalidateUserTokens(testUser.userId);
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });

  beforeEach(() => {
    executed = [];
    mockState = {
      recordExists: true,
      caseStatus: 'Cancelled',
      workflowStatus: 'PendingReview',
      travelMode: 'ManifestCargo',
      journeyCount: 0,
      existingPetIds: [11, 12],
      petInUse: false,
      existingVaccines: [{ PetVaccinationId: 101, VaccineName: 'Rabies' }],
      pendingIntakeTaskExists: false,
      insertedPetId: 99,
    };
  });

  const putReturn = (body: unknown, auth = true) => fetch(`${baseUrl}/api/v1/prebookings/42/return`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      ...(auth ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });

  it('requires authentication', async () => {
    const response = await putReturn(validBody(), false);
    expect(response.status).toBe(401);
  });

  it('updates client, structured address, booking, pets, and vaccines in place and retains prior cancellation feedback', async () => {
    const response = await putReturn(validBody());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.status).toBe('success');
    expect(body.responseData).toEqual({
      preBookingId: 42,
      postBookingId: 55,
      caseRef: 'PB-0055',
      caseStatus: 'Active',
      workflowStatus: 'PendingReview',
    });

    const clientUpdate = executed.find((call) => /UPDATE clients/i.test(call.sql));
    expect(clientUpdate?.params).toMatchObject({
      clientId: 7,
      addressLine1: 'Unit 4',
      addressLine2: 'Marina Tower',
      city: 'Dubai',
      region: 'Dubai',
      postalCode: '00000',
      countryCode: 'AE',
    });

    const prebookingUpdate = executed.find((call) => /UPDATE prebookings/i.test(call.sql));
    expect(prebookingUpdate?.params).toMatchObject({
      preBookingId: 42,
      movementDirection: 'Export',
      travelMode: 'InCabin',
      numberOfPets: 2,
    });

    // Removed pet 12 deleted; existing pet 11 updated; new pet inserted.
    expect(executed.some((call) => /DELETE FROM pets WHERE PetId=:petId/i.test(call.sql) && call.params?.petId === 12)).toBe(true);
    expect(executed.some((call) => /UPDATE pets/i.test(call.sql) && call.params?.petId === 11)).toBe(true);
    expect(executed.some((call) => /INSERT INTO pets/i.test(call.sql))).toBe(true);

    // Reopens postbookings while preserving previous cancellation columns.
    const reopen = executed.find((call) => /UPDATE postbookings/i.test(call.sql));
    expect(reopen?.sql).toMatch(/PreviousCancellationReason=CancellationReason/i);
    expect(reopen?.sql).toMatch(/CancellationReason=NULL/i);
    expect(reopen?.sql).toMatch(/CaseStatus='Active'/i);
    expect(reopen?.sql).toMatch(/WorkflowStatus='PendingReview'/i);

    // Queues a fresh Intake review task for Operations.
    expect(executed.some((call) => /INSERT INTO postbookingtasks/i.test(call.sql) && /'Intake review','PostBooking','Queued'/i.test(call.sql))).toBe(true);
  });

  it('rejects non-returned bookings with 409', async () => {
    mockState.caseStatus = 'Active';
    const response = await putReturn(validBody());
    expect(response.status).toBe(409);
  });

  it('rejects Import direction when reassigning to Operations', async () => {
    const response = await putReturn({ ...validBody(), movementDirection: 'Import' });
    expect(response.status).toBe(422);
  });

  it('rejects removing a pet already linked to a journey', async () => {
    mockState.petInUse = true;
    const response = await putReturn(validBody());
    expect(response.status).toBe(409);
  });

  it('rejects changing travel mode when journeys exist', async () => {
    mockState.journeyCount = 1;
    const response = await putReturn(validBody());
    expect(response.status).toBe(409);
  });

  it('sends blank optional values as NULL without comparing parameters to literals in SQL', async () => {
    const body = validBody();
    body.client.addressLine2 = '';
    const response = await putReturn(body);
    expect(response.status).toBe(200);
    expect(executed.find((call) => /UPDATE clients/i.test(call.sql))?.params?.addressLine2).toBeNull();
    expect(executed.some((call) => /NULLIF\(:|:\w+\s*(=|<>)\s*'/.test(call.sql))).toBe(false);
  });

  it('rejects a pet without any vaccination', async () => {
    const invalid = validBody();
    invalid.pets[1].vaccines = [];
    const response = await putReturn(invalid);
    expect(response.status).toBe(422);
    expect(executed.some((call) => /UPDATE clients/i.test(call.sql))).toBe(false);
  });

  it('rejects invalid structured address payloads', async () => {
    const invalid = validBody();
    invalid.client.countryCode = 'INVALID';
    const response = await putReturn(invalid);
    expect(response.status).toBe(422);
  });
});
