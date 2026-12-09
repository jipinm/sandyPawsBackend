import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { app } from './app.js';
import { env } from './config/env.js';
import { createAccessToken } from './shared/auth/accessToken.js';
import { registerLatestTokenSession, invalidateUserTokens } from './shared/auth/tokenSessionStore.js';
import { pool } from './shared/db/pool.js';

const enabled = process.env.RUN_MYSQL_INTEGRATION_TESTS === '1';
const mysqlSuite = enabled ? describe : describe.skip;

type CreatedBooking = {
  preBookingId: number;
  postBookingId: number | null;
  caseRef: string | null;
};

mysqlSuite('MariaDB/MySQL Pre-Booking workflow', () => {
  let server: Server;
  let baseUrl = '';
  let accessToken = '';
  let userId = 0;
  let breedId = 0;
  let defaultVaccineId = 0;
  let explicitVaccineId = 0;
  let fixtureSuffix = '';
  const clientEmails: string[] = [];

  const api = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'https',
        ...(init.headers ?? {}),
      },
    });
    const body = await response.json() as {
      status: string;
      responseData: Record<string, unknown> | string;
      responseCode: string;
    };
    return { response, body };
  };

  const payload = (email: string, phone: string, direction: 'Import' | 'Export', breed: number) => ({
    client: {
      name: `Integration ${fixtureSuffix}`,
      phone,
      email,
      address: 'Integration test address',
    },
    movementDirection: direction,
    travelMode: 'InCabin',
    travelPreferences: null,
    pets: [
      { petName: 'Default checklist pet', petType: 'dog', breedId: breed, vaccines: [] },
      {
        petName: 'Explicit vaccine pet',
        petType: 'cat',
        breedId: null,
        vaccines: [{ name: `Explicit vaccine ${fixtureSuffix}`, status: 'Completed' }],
      },
    ],
  });

  const createBooking = async (
    email: string,
    phone: string,
    direction: 'Import' | 'Export',
  ): Promise<CreatedBooking> => {
    clientEmails.push(email);
    const { response, body } = await api('/api/v1/prebookings', {
      method: 'POST',
      body: JSON.stringify(payload(email, phone, direction, breedId)),
    });
    expect(response.status).toBe(201);
    expect(body.status).toBe('success');
    return body.responseData as CreatedBooking;
  };

  beforeAll(async () => {
    if (!/_test$/i.test(env.db.database)) {
      throw new Error('Refusing MySQL integration tests: DB_DATABASE must end with _test.');
    }

    const [users] = await pool.execute(
      'SELECT UserId,FullName,Email,Role FROM Users WHERE IsActive=1 ORDER BY UserId LIMIT 1',
    );
    const user = (users as Array<{
      UserId: number;
      FullName: string;
      Email: string;
      Role: string;
    }>)[0];
    if (!user) throw new Error('The integration database needs one active Users row.');
    userId = user.UserId;
    const authUser = { userId: user.UserId, email: user.Email, role: user.Role, name: user.FullName };
    accessToken = createAccessToken(authUser);
    registerLatestTokenSession(authUser, accessToken);

    fixtureSuffix = `int-${randomUUID()}`;
    const defaultVaccine = `Default vaccine ${fixtureSuffix}`;
    const explicitVaccine = `Explicit vaccine ${fixtureSuffix}`;
    const [breedInsert] = await pool.execute(
      'INSERT INTO Breeds (PetType,BreedName) VALUES (:petType,:breedName)',
      { petType: 'Dog', breedName: `Integration breed ${fixtureSuffix}` },
    );
    breedId = (breedInsert as { insertId: number }).insertId;
    const [defaultInsert] = await pool.execute(
      'INSERT INTO Vaccines (VaccineName) VALUES (:vaccineName)',
      { vaccineName: defaultVaccine },
    );
    defaultVaccineId = (defaultInsert as { insertId: number }).insertId;
    const [explicitInsert] = await pool.execute(
      'INSERT INTO Vaccines (VaccineName) VALUES (:vaccineName)',
      { vaccineName: explicitVaccine },
    );
    explicitVaccineId = (explicitInsert as { insertId: number }).insertId;
    await pool.execute(
      'INSERT INTO BreedVaccines (BreedId,VaccineId) VALUES (:breedId,:vaccineId)',
      { breedId, vaccineId: defaultVaccineId },
    );

    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 30_000);

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
    invalidateUserTokens(userId);

    for (const email of clientEmails) {
      const [clientRows] = await pool.execute(
        'SELECT ClientId FROM Clients WHERE ClientEmail=:email',
        { email },
      );
      const clientId = (clientRows as Array<{ ClientId: number }>)[0]?.ClientId;
      if (!clientId) continue;

      await pool.execute(
        `DELETE t FROM PostBookingTasks t
         JOIN PostBookings pb ON pb.PostBookingId=t.PostBookingId
         JOIN PreBookings p ON p.PreBookingId=pb.PreBookingId
         WHERE p.ClientId=:clientId`,
        { clientId },
      );
      await pool.execute(
        'DELETE FROM PostBookings WHERE PreBookingId IN (SELECT PreBookingId FROM PreBookings WHERE ClientId=:clientId)',
        { clientId },
      );
      await pool.execute(
        `DELETE pv FROM PetVaccinations pv JOIN Pets x ON x.PetId=pv.PetId
         JOIN PreBookings p ON p.PreBookingId=x.PreBookingId WHERE p.ClientId=:clientId`,
        { clientId },
      );
      await pool.execute(
        'DELETE x FROM Pets x JOIN PreBookings p ON p.PreBookingId=x.PreBookingId WHERE p.ClientId=:clientId',
        { clientId },
      );
      await pool.execute('DELETE FROM PreBookings WHERE ClientId=:clientId', { clientId });
      await pool.execute('DELETE FROM Clients WHERE ClientId=:clientId', { clientId });
    }

    if (breedId) {
      await pool.execute('DELETE FROM BreedVaccines WHERE BreedId=:breedId', { breedId });
      await pool.execute('DELETE FROM Breeds WHERE BreedId=:breedId', { breedId });
    }
    if (defaultVaccineId) {
      await pool.execute('DELETE FROM Vaccines WHERE VaccineId=:vaccineId', { vaccineId: defaultVaccineId });
    }
    if (explicitVaccineId) {
      await pool.execute('DELETE FROM Vaccines WHERE VaccineId=:vaccineId', { vaccineId: explicitVaccineId });
    }
    await pool.end();
  }, 30_000);

  it('persists Import and Export bookings and reflects their intended API/dashboard stages', async () => {
    const { response: initialDashboardResponse, body: initialDashboardBody } = await api('/api/v1/dashboard');
    expect(initialDashboardResponse.status).toBe(200);
    const initialDashboard = initialDashboardBody.responseData as {
      tiles: { PendingIntakeReview: number };
      needsAttention: Array<{ PreBookingId: number; IssueCode: string }>;
    };

    const importEmail = `import-${fixtureSuffix}@example.test`;
    const exportEmail = `export-${fixtureSuffix}@example.test`;
    const imported = await createBooking(importEmail, '+971501234567', 'Import');
    const exported = await createBooking(exportEmail, '+971501234568', 'Export');
    expect(imported.postBookingId).toBeNull();
    expect(imported.caseRef).toBeNull();
    expect(exported.postBookingId).toEqual(expect.any(Number));
    expect(exported.caseRef).toEqual(expect.any(String));

    const [persistedRows] = await pool.execute(
      `SELECT c.ClientEmail,p.PreBookingId,p.MovementDirection,p.NumberOfPets,
              x.PetId,x.PetName,x.PetType,x.BreedId,v.VaccineName,pv.Status,
              pb.PostBookingId,pb.WorkflowStatus,t.TaskType,t.TaskStatus
       FROM Clients c JOIN PreBookings p ON p.ClientId=c.ClientId
       JOIN Pets x ON x.PreBookingId=p.PreBookingId
       LEFT JOIN PetVaccinations pv ON pv.PetId=x.PetId
       LEFT JOIN Vaccines v ON v.VaccineId=pv.VaccineId
       LEFT JOIN PostBookings pb ON pb.PreBookingId=p.PreBookingId
       LEFT JOIN PostBookingTasks t ON t.PostBookingId=pb.PostBookingId
       WHERE c.ClientEmail IN (:importEmail,:exportEmail)
       ORDER BY c.ClientEmail,x.PetId,v.VaccineName`,
      { importEmail, exportEmail },
    );
    const persisted = persistedRows as Array<Record<string, unknown>>;
    expect(persisted).toHaveLength(4);
    for (const row of persisted) {
      expect(row.NumberOfPets).toBe(2);
      expect(row.PetName).toEqual(expect.stringMatching(/^(Default checklist pet|Explicit vaccine pet)$/));
    }
    expect(persisted.filter((row) => row.PetName === 'Default checklist pet')
      .every((row) => row.PetType === 'dog' && row.BreedId === breedId)).toBe(true);
    expect(persisted.filter((row) => row.PetName === 'Explicit vaccine pet')
      .every((row) => row.PetType === 'cat' && row.BreedId === null)).toBe(true);
    expect(persisted.filter((row) => row.ClientEmail === exportEmail)
      .every((row) => row.WorkflowStatus === 'PendingReview' && row.TaskType === 'Intake review'
        && row.TaskStatus === 'Queued')).toBe(true);
    expect(persisted.filter((row) => row.VaccineName === `Default vaccine ${fixtureSuffix}`))
      .toHaveLength(2);
    expect(persisted.filter((row) => row.VaccineName === `Default vaccine ${fixtureSuffix}`)
      .every((row) => row.Status === 'Unconfirmed')).toBe(true);
    expect(persisted.filter((row) => row.VaccineName === `Explicit vaccine ${fixtureSuffix}`))
      .toHaveLength(2);
    expect(persisted.filter((row) => row.VaccineName === `Explicit vaccine ${fixtureSuffix}`)
      .every((row) => row.Status === 'Completed')).toBe(true);

    const [allResult, importStageResult, exportStageResult] = await Promise.all([
      api('/api/v1/prebookings'),
      api('/api/v1/prebookings?stage=NotHandedOver'),
      api('/api/v1/prebookings?stage=PendingReview'),
    ]);
    for (const result of [allResult, importStageResult, exportStageResult]) {
      expect(result.response.status).toBe(200);
      expect(result.body.status).toBe('success');
    }
    const items = (allResult.body.responseData as { items: Array<Record<string, unknown>> }).items;
    const importItem = items.find((item) => item.PreBookingId === imported.preBookingId);
    const exportItem = items.find((item) => item.PreBookingId === exported.preBookingId);
    expect(importItem).toMatchObject({
      ClientEmail: importEmail,
      MovementDirection: 'Import',
      PipelineStage: 'NotHandedOver',
      PostBookingId: null,
    });
    expect(exportItem).toMatchObject({
      ClientEmail: exportEmail,
      MovementDirection: 'Export',
      PipelineStage: 'PendingReview',
      PostBookingId: exported.postBookingId,
    });
    expect((importStageResult.body.responseData as { items: Array<{ PreBookingId: number }> }).items)
      .toEqual(expect.arrayContaining([expect.objectContaining({ PreBookingId: imported.preBookingId })]));
    expect((importStageResult.body.responseData as { items: Array<{ PreBookingId: number }> }).items)
      .not.toEqual(expect.arrayContaining([expect.objectContaining({ PreBookingId: exported.preBookingId })]));
    expect((exportStageResult.body.responseData as { items: Array<{ PreBookingId: number }> }).items)
      .toEqual(expect.arrayContaining([expect.objectContaining({ PreBookingId: exported.preBookingId })]));
    expect((exportStageResult.body.responseData as { items: Array<{ PreBookingId: number }> }).items)
      .not.toEqual(expect.arrayContaining([expect.objectContaining({ PreBookingId: imported.preBookingId })]));

    const { response: dashboardResponse, body: dashboardBody } = await api('/api/v1/dashboard');
    expect(dashboardResponse.status).toBe(200);
    const dashboard = dashboardBody.responseData as {
      tiles: { PendingIntakeReview: number };
      needsAttention: Array<{ PreBookingId: number; IssueCode: string }>;
      todayUpcoming: Array<{ PreBookingId?: number }>;
      monthPlanned: Array<{ PreBookingId?: number }>;
    };
    expect(dashboard.tiles.PendingIntakeReview).toBe(initialDashboard.tiles.PendingIntakeReview + 1);
    expect(dashboard.needsAttention).toContainEqual(expect.objectContaining({
      PreBookingId: exported.preBookingId,
      IssueCode: 'NewIntakeSubmitted',
    }));
    expect(dashboard.needsAttention).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ PreBookingId: imported.preBookingId }),
    ]));
    expect(dashboard.todayUpcoming).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ PreBookingId: imported.preBookingId }),
    ]));
    expect(dashboard.monthPlanned).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ PreBookingId: imported.preBookingId }),
    ]));
  }, 30_000);

  it('rolls back the newly inserted client when a later pet insert violates a foreign key', async () => {
    const email = `rollback-${fixtureSuffix}@example.test`;
    clientEmails.push(email);
    const { response, body } = await api('/api/v1/prebookings', {
      method: 'POST',
      body: JSON.stringify({
        ...payload(email, '+971501234569', 'Export', breedId),
        pets: [{ petName: 'Invalid breed', petType: 'dog', breedId: 2147483647, vaccines: [] }],
      }),
    });
    expect(response.status).toBe(500);
    expect(body.status).toBe('failed');

    const [rows] = await pool.execute(
      'SELECT ClientId FROM Clients WHERE ClientEmail=:email',
      { email },
    );
    expect(rows).toHaveLength(0);
  }, 30_000);
});
