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
  let accountsAccessToken = '';
  let operationsAccessToken = '';
  let userId = 0;
  let breedId = 0;
  let defaultVaccineId = 0;
  let explicitVaccineId = 0;
  let fixtureSuffix = '';
  const clientEmails: string[] = [];

  const apiAs = async (token: string, path: string, init: RequestInit = {}) => {
    const response = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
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
  const api = (path: string, init: RequestInit = {}) => apiAs(accessToken, path, init);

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
      {
        petName: 'Default checklist pet',
        petType: 'dog',
        breedId: breed,
        vaccines: [{ name: `Explicit vaccine ${fixtureSuffix}`, status: 'Completed' }],
      },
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
      'SELECT UserId,FullName,Email,Role FROM users WHERE IsActive=1 ORDER BY UserId LIMIT 1',
    );
    const user = (users as Array<{
      UserId: number;
      FullName: string;
      Email: string;
      Role: string;
    }>)[0];
    if (!user) throw new Error('The integration database needs one active users row.');
    userId = user.UserId;
    const authUser = { userId: user.UserId, email: user.Email, role: user.Role, name: user.FullName };
    accessToken = createAccessToken(authUser);
    registerLatestTokenSession(authUser, accessToken);

    const [accountsRows] = await pool.execute(
      `SELECT UserId,FullName,Email,Role FROM users
       WHERE IsActive=1 AND Role IN ('Accounts','Admin')
       ORDER BY CASE WHEN Role='Accounts' THEN 0 ELSE 1 END,UserId LIMIT 1`,
    );
    const accountsUser = (accountsRows as Array<{
      UserId: number;
      FullName: string;
      Email: string;
      Role: string;
    }>)[0];
    if (!accountsUser) throw new Error('The integration database needs an active Accounts or Admin user.');
    if (accountsUser.UserId === user.UserId) {
      accountsAccessToken = accessToken;
    } else {
      const accountsAuthUser = {
        userId: accountsUser.UserId,
        email: accountsUser.Email,
        role: accountsUser.Role,
        name: accountsUser.FullName,
      };
      accountsAccessToken = createAccessToken(accountsAuthUser);
      registerLatestTokenSession(accountsAuthUser, accountsAccessToken);
    }

    const [operationsRows] = await pool.execute(
      `SELECT UserId,FullName,Email,Role FROM users
       WHERE IsActive=1 AND Role IN ('Operations','Admin')
       ORDER BY CASE WHEN Role='Operations' THEN 0 ELSE 1 END,UserId LIMIT 1`,
    );
    const operationsUser = (operationsRows as Array<{ UserId: number; FullName: string; Email: string; Role: string }>)[0];
    if (!operationsUser) throw new Error('The integration database needs an active Operations or Admin user.');
    if (operationsUser.UserId === user.UserId) {
      operationsAccessToken = accessToken;
    } else if (operationsUser.UserId === accountsUser.UserId) {
      operationsAccessToken = accountsAccessToken;
    } else {
      const operationsAuthUser = {
        userId: operationsUser.UserId,
        email: operationsUser.Email,
        role: operationsUser.Role,
        name: operationsUser.FullName,
      };
      operationsAccessToken = createAccessToken(operationsAuthUser);
      registerLatestTokenSession(operationsAuthUser, operationsAccessToken);
    }

    fixtureSuffix = `int-${randomUUID()}`;
    const defaultVaccine = `Default vaccine ${fixtureSuffix}`;
    const explicitVaccine = `Explicit vaccine ${fixtureSuffix}`;
    const [breedInsert] = await pool.execute(
      'INSERT INTO breeds (PetType,BreedName) VALUES (:petType,:breedName)',
      { petType: 'Dog', breedName: `Integration breed ${fixtureSuffix}` },
    );
    breedId = (breedInsert as { insertId: number }).insertId;
    const [defaultInsert] = await pool.execute(
      'INSERT INTO vaccines (VaccineName) VALUES (:vaccineName)',
      { vaccineName: defaultVaccine },
    );
    defaultVaccineId = (defaultInsert as { insertId: number }).insertId;
    const [explicitInsert] = await pool.execute(
      'INSERT INTO vaccines (VaccineName) VALUES (:vaccineName)',
      { vaccineName: explicitVaccine },
    );
    explicitVaccineId = (explicitInsert as { insertId: number }).insertId;
    await pool.execute(
      'INSERT INTO breedvaccines (BreedId,VaccineId) VALUES (:breedId,:vaccineId)',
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
        'SELECT ClientId FROM clients WHERE ClientEmail=:email',
        { email },
      );
      const clientId = (clientRows as Array<{ ClientId: number }>)[0]?.ClientId;
      if (!clientId) continue;

      await pool.execute(
        `DELETE t FROM postbookingtasks t
         JOIN postbookings pb ON pb.PostBookingId=t.PostBookingId
         JOIN prebookings p ON p.PreBookingId=pb.PreBookingId
         WHERE p.ClientId=:clientId`,
        { clientId },
      );
      await pool.execute(
        `DELETE t FROM postbookingpayments t
         JOIN postbookings pb ON pb.PostBookingId=t.PostBookingId
         JOIN prebookings p ON p.PreBookingId=pb.PreBookingId
         WHERE p.ClientId=:clientId`,
        { clientId },
      );
      await pool.execute(
        `DELETE t FROM postbookingpaymentrequests t
         JOIN postbookings pb ON pb.PostBookingId=t.PostBookingId
         JOIN prebookings p ON p.PreBookingId=pb.PreBookingId
         WHERE p.ClientId=:clientId`,
        { clientId },
      );
      await pool.execute(
        'DELETE FROM postbookings WHERE PreBookingId IN (SELECT PreBookingId FROM prebookings WHERE ClientId=:clientId)',
        { clientId },
      );
      await pool.execute(
        `DELETE pv FROM petvaccinations pv JOIN pets x ON x.PetId=pv.PetId
         JOIN prebookings p ON p.PreBookingId=x.PreBookingId WHERE p.ClientId=:clientId`,
        { clientId },
      );
      await pool.execute(
        'DELETE x FROM pets x JOIN prebookings p ON p.PreBookingId=x.PreBookingId WHERE p.ClientId=:clientId',
        { clientId },
      );
      await pool.execute('DELETE FROM prebookings WHERE ClientId=:clientId', { clientId });
      await pool.execute('DELETE FROM clients WHERE ClientId=:clientId', { clientId });
    }

    if (breedId) {
      await pool.execute('DELETE FROM breedvaccines WHERE BreedId=:breedId', { breedId });
      await pool.execute('DELETE FROM breeds WHERE BreedId=:breedId', { breedId });
    }
    if (defaultVaccineId) {
      await pool.execute('DELETE FROM vaccines WHERE VaccineId=:vaccineId', { vaccineId: defaultVaccineId });
    }
    if (explicitVaccineId) {
      await pool.execute('DELETE FROM vaccines WHERE VaccineId=:vaccineId', { vaccineId: explicitVaccineId });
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
    expect(exported.postBookingId).toBeNull();
    expect(exported.caseRef).toBeNull();

    const [persistedRows] = await pool.execute(
      `SELECT c.ClientEmail,p.PreBookingId,p.MovementDirection,p.NumberOfPets,
              x.PetId,x.PetName,x.PetType,x.BreedId,v.VaccineName,pv.Status,
              pb.PostBookingId,pb.WorkflowStatus,t.TaskType,t.TaskStatus
       FROM clients c JOIN prebookings p ON p.ClientId=c.ClientId
       JOIN pets x ON x.PreBookingId=p.PreBookingId
       LEFT JOIN petvaccinations pv ON pv.PetId=x.PetId
       LEFT JOIN vaccines v ON v.VaccineId=pv.VaccineId
       LEFT JOIN postbookings pb ON pb.PreBookingId=p.PreBookingId
       LEFT JOIN postbookingtasks t ON t.PostBookingId=pb.PostBookingId
       WHERE c.ClientEmail IN (:importEmail,:exportEmail)
       ORDER BY c.ClientEmail,x.PetId,v.VaccineName`,
      { importEmail, exportEmail },
    );
    const persisted = persistedRows as Array<Record<string, unknown>>;
    // Breed default vaccines added by the create procedure are removed again.
    expect(persisted).toHaveLength(4);
    for (const row of persisted) {
      expect(row.NumberOfPets).toBe(2);
      expect(row.PetName).toEqual(expect.stringMatching(/^(Default checklist pet|Explicit vaccine pet)$/));
    }
    expect(persisted.filter((row) => row.PetName === 'Default checklist pet')
      .every((row) => row.PetType === 'dog' && row.BreedId === breedId)).toBe(true);
    expect(persisted.filter((row) => row.PetName === 'Explicit vaccine pet')
      .every((row) => row.PetType === 'cat' && row.BreedId === null)).toBe(true);
    expect(persisted.every((row) => row.PostBookingId === null && row.WorkflowStatus === null
      && row.TaskType === null && row.TaskStatus === null)).toBe(true);
    expect(persisted.filter((row) => row.VaccineName === `Default vaccine ${fixtureSuffix}`))
      .toHaveLength(0);
    expect(persisted.filter((row) => row.VaccineName === `Explicit vaccine ${fixtureSuffix}`))
      .toHaveLength(4);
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
      PipelineStage: 'NotHandedOver',
      PostBookingId: null,
    });
    expect((importStageResult.body.responseData as { items: Array<{ PreBookingId: number }> }).items)
      .toEqual(expect.arrayContaining([expect.objectContaining({ PreBookingId: imported.preBookingId })]));
    expect((importStageResult.body.responseData as { items: Array<{ PreBookingId: number }> }).items)
      .not.toEqual(expect.arrayContaining([expect.objectContaining({ PreBookingId: exported.preBookingId })]));
    expect((exportStageResult.body.responseData as { items: Array<{ PreBookingId: number }> }).items)
      .not.toEqual(expect.arrayContaining([expect.objectContaining({ PreBookingId: exported.preBookingId })]));

    const prePromotionDashboard = await api('/api/v1/dashboard');
    expect((prePromotionDashboard.body.responseData as { tiles: { PendingIntakeReview: number } })
      .tiles.PendingIntakeReview).toBe(initialDashboard.tiles.PendingIntakeReview);
    const promotion = await api(`/api/v1/prebookings/${exported.preBookingId}/promote`, { method: 'POST' });
    expect(promotion.response.status).toBe(201);
    const promotedCase = promotion.body.responseData as { postBookingId: number; caseRef: string };
    expect(promotedCase.postBookingId).toEqual(expect.any(Number));

    const postBookingList = await api('/api/v1/postbookings?department=Post-Booking');
    const accountsList = await api('/api/v1/postbookings?department=Accounts');
    const pendingReviewPreBookings = await api('/api/v1/prebookings?stage=PendingReview');
    expect(pendingReviewPreBookings.response.status).toBe(200);
    expect((pendingReviewPreBookings.body.responseData as {
      items: Array<{ PreBookingId: number }>;
    }).items).toEqual(expect.arrayContaining([
      expect.objectContaining({ PreBookingId: exported.preBookingId }),
    ]));
    expect((postBookingList.body.responseData as { items: Array<{ PostBookingId: number }> }).items)
      .not.toEqual(expect.arrayContaining([expect.objectContaining({ PostBookingId: promotedCase.postBookingId })]));
    expect((accountsList.body.responseData as { items: Array<{ PostBookingId: number }> }).items)
      .not.toEqual(expect.arrayContaining([expect.objectContaining({ PostBookingId: promotedCase.postBookingId })]));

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
        pets: [{
          petName: 'Invalid breed',
          petType: 'dog',
          breedId: 2147483647,
          vaccines: [{ name: `Explicit vaccine ${fixtureSuffix}`, status: 'Completed' }],
        }],
      }),
    });
    expect(response.status).toBe(500);
    expect(body.status).toBe('failed');

    const [rows] = await pool.execute(
      'SELECT ClientId FROM clients WHERE ClientEmail=:email',
      { email },
    );
    expect(rows).toHaveLength(0);
  }, 30_000);

  it('keeps Pending Review out of department worklists until approval hands the payment request to Post-Booking', async () => {
    const approved = await createBooking(`approved-${fixtureSuffix}@example.test`, '+971501234570', 'Export');
    const cancelled = await createBooking(`cancelled-${fixtureSuffix}@example.test`, '+971501234571', 'Export');
    const approvedPromotion = await api(`/api/v1/prebookings/${approved.preBookingId}/promote`, { method: 'POST' });
    const cancelledPromotion = await api(`/api/v1/prebookings/${cancelled.preBookingId}/promote`, { method: 'POST' });
    expect(approvedPromotion.response.status).toBe(201);
    expect(cancelledPromotion.response.status).toBe(201);
    approved.postBookingId = (approvedPromotion.body.responseData as { postBookingId: number }).postBookingId;
    cancelled.postBookingId = (cancelledPromotion.body.responseData as { postBookingId: number }).postBookingId;

    const [promotionRows] = await pool.execute(
      `SELECT pb.PreBookingId,pb.WorkflowStatus,t.TaskType,t.AssignedTeam,t.TaskStatus
       FROM postbookings pb JOIN postbookingtasks t ON t.PostBookingId=pb.PostBookingId
       WHERE pb.PostBookingId=:postBookingId`,
      { postBookingId: approved.postBookingId },
    );
    expect(promotionRows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        PreBookingId: approved.preBookingId,
        WorkflowStatus: 'PendingReview',
        TaskType: 'Intake review',
        AssignedTeam: 'PostBooking',
        TaskStatus: 'Queued',
      }),
    ]));

    const missingReason = await api(`/api/v1/postbookings/${cancelled.postBookingId}/cancel-intake`, {
      method: 'POST',
      body: JSON.stringify({ reason: '   ' }),
    });
    expect(missingReason.response.status).toBe(422);
    const [cancelledBeforeReason] = await pool.execute(
      `SELECT WorkflowStatus,CaseStatus FROM postbookings WHERE PostBookingId=:postBookingId`,
      { postBookingId: cancelled.postBookingId },
    );
    expect(cancelledBeforeReason).toEqual([{ WorkflowStatus: 'PendingReview', CaseStatus: 'Active' }]);

    const feedback = 'The export itinerary requires clarification before intake.';
    const cancelResult = await api(`/api/v1/postbookings/${cancelled.postBookingId}/cancel-intake`, {
      method: 'POST',
      body: JSON.stringify({ reason: feedback }),
    });
    expect(cancelResult.response.status).toBe(200);
    const returnedPreBooking = await api('/api/v1/prebookings?stage=Cancelled');
    const returnedItems = (returnedPreBooking.body.responseData as {
      items: Array<Record<string, unknown>>;
    }).items;
    expect(returnedItems).toEqual(expect.arrayContaining([
      expect.objectContaining({
        PreBookingId: cancelled.preBookingId,
        PipelineStage: 'Cancelled',
        CancellationReason: feedback,
        CancelledBy: 'cancelled_by_operations',
      }),
    ]));
    const [cancelledTaskRows] = await pool.execute(
      `SELECT TaskStatus FROM postbookingtasks
       WHERE PostBookingId=:postBookingId AND TaskType='Intake review'`,
      { postBookingId: cancelled.postBookingId },
    );
    expect(cancelledTaskRows).toEqual([{ TaskStatus: 'Completed' }]);

    const approval = await api(`/api/v1/postbookings/${approved.postBookingId}/approve`, { method: 'POST' });
    expect(approval.response.status).toBe(200);
    const postApprovalQueue = await api('/api/v1/postbookings?department=Post-Booking');
    const accountsPaymentQueue = await api('/api/v1/postbookings?department=Accounts');
    expect((postApprovalQueue.body.responseData as { items: Array<{ PostBookingId: number }> }).items)
      .toEqual(expect.arrayContaining([expect.objectContaining({ PostBookingId: approved.postBookingId })]));
    expect((accountsPaymentQueue.body.responseData as { items: Array<{ PostBookingId: number }> }).items)
      .not.toEqual(expect.arrayContaining([expect.objectContaining({ PostBookingId: approved.postBookingId })]));
    const [pendingRequestRows] = await pool.execute(
      `SELECT pb.WorkflowStatus,t.TaskType,t.AssignedTeam,t.TaskStatus
       FROM postbookings pb JOIN postbookingtasks t ON t.PostBookingId=pb.PostBookingId
       WHERE pb.PostBookingId=:postBookingId ORDER BY t.TaskId`,
      { postBookingId: approved.postBookingId },
    );
    expect(pendingRequestRows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        WorkflowStatus: 'AwaitingDownPayment',
        TaskType: 'Payment request',
        AssignedTeam: 'PostBooking',
        TaskStatus: 'Queued',
      }),
    ]));

    const earlyConfirmation = await apiAs(
      accountsAccessToken,
      `/api/v1/postbookings/${approved.postBookingId}/confirm-down-payment`,
      { method: 'POST', body: JSON.stringify({ receiptType: 'full' }) },
    );
    expect(earlyConfirmation.response.status).toBe(409);

    const requestResult = await apiAs(
      operationsAccessToken,
      `/api/v1/postbookings/${approved.postBookingId}/record-payment-request`,
      {
        method: 'POST',
        body: JSON.stringify({ plan: 'full', totalAmountMinor: 100000, depositAmountMinor: 0, requestChannel: 'Email' }),
      },
    );
    expect(requestResult.response.status).toBe(200);
    const [requestTasks] = await pool.execute(
      `SELECT TaskType,TaskStatus FROM postbookingtasks
       WHERE PostBookingId=:postBookingId ORDER BY TaskId`,
      { postBookingId: approved.postBookingId },
    );
    expect(requestTasks).toEqual([
      { TaskType: 'Intake review', TaskStatus: 'Completed' },
      { TaskType: 'Payment request', TaskStatus: 'Completed' },
      { TaskType: 'Payment confirmation', TaskStatus: 'Queued' },
    ]);

    const confirmation = await apiAs(
      accountsAccessToken,
      `/api/v1/postbookings/${approved.postBookingId}/confirm-down-payment`,
      { method: 'POST', body: JSON.stringify({ receiptType: 'full' }) },
    );
    expect(confirmation.response.status).toBe(200);
    const [activeCaseRows] = await pool.execute(
      `SELECT WorkflowStatus,DownPaymentConfirmedByUserId
       FROM postbookings WHERE PostBookingId=:postBookingId`,
      { postBookingId: approved.postBookingId },
    );
    expect(activeCaseRows).toEqual([{
      WorkflowStatus: 'OperationsActive',
      DownPaymentConfirmedByUserId: expect.any(Number),
    }]);
    const operationsQueue = await api('/api/v1/postbookings?department=Post-Booking');
    const accountsBalanceQueue = await api('/api/v1/postbookings?department=Accounts');
    expect((operationsQueue.body.responseData as { items: Array<{ PostBookingId: number }> }).items)
      .toEqual(expect.arrayContaining([expect.objectContaining({ PostBookingId: approved.postBookingId })]));
    expect((accountsBalanceQueue.body.responseData as { items: Array<{ PostBookingId: number }> }).items)
      .not.toEqual(expect.arrayContaining([expect.objectContaining({ PostBookingId: approved.postBookingId })]));
  }, 30_000);
});
