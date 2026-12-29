import { Router } from 'express';
import z from 'zod';
import { withConnection, withTransaction } from '../../shared/db/pool.js';
import { requireAuth } from '../../shared/middleware/auth.js';
import { AppError } from '../../shared/errors/AppError.js';
import { sendSuccess } from '../../shared/http/response.js';

const petSchema = z.object({
  petName: z.string().trim().max(150).optional().default(''),
  petType: z.enum(['dog', 'cat', 'other']),
  breedId: z.number().int().positive().nullable(),
  vaccines: z.array(z.object({
    name: z.string().trim().min(1).max(150),
    status: z.enum(['Unconfirmed', 'Pending', 'Completed']),
  })).default([]),
});

const createSchema = z.object({
  client: z.object({
    name: z.string().trim().min(1).max(150),
    phone: z.string().trim().regex(/^\+[1-9]\d{6,14}$/),
    email: z.string().trim().email().max(254),
    address: z.string().trim().min(1).max(500),
  }),
  movementDirection: z.enum(['Import', 'Export']),
  travelMode: z.enum(['InCabin', 'ExcessBaggage', 'ManifestCargo', 'PrivateJet', 'LandTransport']),
  travelPreferences: z.string().max(1000).nullable().optional(),
  pets: z.array(petSchema).min(1),
});

const returnPetSchema = z.object({
  petId: z.number().int().positive().optional(),
  petName: z.string().trim().max(150).optional().default(''),
  petType: z.enum(['dog', 'cat', 'other']),
  breedId: z.number().int().positive().nullable(),
  vaccines: z.array(z.object({
    name: z.string().trim().min(1).max(150),
    status: z.enum(['Unconfirmed', 'Pending', 'Completed']),
  })).default([]),
});

const returnUpdateSchema = z.object({
  client: z.object({
    name: z.string().trim().min(1).max(150),
    phone: z.string().trim().regex(/^\+[1-9]\d{6,14}$/),
    email: z.string().trim().email().max(254),
    address: z.string().trim().min(1).max(500),
    addressLine1: z.string().trim().min(1).max(125),
    addressLine2: z.string().trim().max(125).optional().default(''),
    city: z.string().trim().min(1).max(70),
    region: z.string().trim().max(70).optional().default(''),
    postalCode: z.string().trim().max(20).optional().default(''),
    countryCode: z.string().trim().regex(/^[A-Za-z]{2}$/).transform((value) => value.toUpperCase()),
  }),
  movementDirection: z.enum(['Import', 'Export']),
  travelMode: z.enum(['InCabin', 'ExcessBaggage', 'ManifestCargo', 'PrivateJet', 'LandTransport']),
  travelPreferences: z.string().max(1000).nullable().optional(),
  pets: z.array(returnPetSchema).min(1),
});

const vaccineUpdateSchema = z.object({
  vaccineName: z.string().trim().min(1).max(150),
  status: z.enum(['Unconfirmed', 'Pending', 'Completed']),
});

const checklistUpdateSchema = z.object({
  item: z.enum(['Passport', 'VaccinationRecords']),
  collected: z.boolean(),
});

const idSchema = z.coerce.number().int().positive();

const VACCINATION_REQUIRED_MESSAGE = 'Add at least one vaccination for every pet.';

function requireVaccination(pets: Array<{ vaccines: Array<{ status: string }> }>) {
  if (pets.some((pet) => !pet.vaccines.length)) {
    throw new AppError(422, VACCINATION_REQUIRED_MESSAGE, 'VACCINATION_REQUIRED');
  }
}

export const prebookingRouter = Router();
prebookingRouter.use(requireAuth);

prebookingRouter.get('/catalogs', async (_req, res, next) => {
  try {
    const result = await withConnection(async (db) => db.query(`
      SELECT BreedId,PetType,BreedName FROM breeds ORDER BY PetType,BreedName;
      SELECT VaccineId,VaccineName FROM vaccines ORDER BY VaccineName;
      SELECT b.BreedId,v.VaccineId,v.VaccineName
      FROM breedvaccines bv
      JOIN breeds b ON b.BreedId=bv.BreedId
      JOIN vaccines v ON v.VaccineId=bv.VaccineId
      ORDER BY b.PetType,b.BreedName,v.VaccineName;
      SELECT Category,ParentCode,OptionCode,OptionLabel,SortOrder
      FROM referenceoptions
      WHERE IsActive=1
      ORDER BY Category,SortOrder,OptionLabel;
    `));
    const recordsets = result[0] as unknown as Array<Array<Record<string, unknown>>>;
    sendSuccess(res, {
      breeds: recordsets[0],
      vaccines: recordsets[1],
      breedVaccines: recordsets[2],
      referenceOptions: recordsets[3],
    });
  } catch (error) {
    next(error);
  }
});

prebookingRouter.get('/', async (req, res, next) => {
  try {
    const stage = typeof req.query.stage === 'string' ? req.query.stage : '';
    const result = await withConnection(async (db) => db.query(`
        SELECT p.PreBookingId,p.ClientId,c.ClientName,c.ClientPhoneNumber,c.ClientEmail,c.ClientAddress,
               c.AddressLine1,c.AddressLine2,c.City,c.Region,c.PostalCode,c.CountryCode,
               u.FullName AS CreatedBy,
               p.MovementDirection,p.TravelMode,p.TravelPreferences,p.NumberOfPets,p.CreatedAt,
               pb.WorkflowStatus,
               CASE WHEN pb.PostBookingId IS NULL THEN 'NotHandedOver'
                    WHEN pb.CaseStatus<>'Active' THEN pb.CaseStatus
                    ELSE pb.WorkflowStatus END AS PipelineStage,
               pb.PostBookingId,
               fn_CaseReference(pb.PostBookingId) AS CaseRef,
               pb.CaseStatus,pb.CancellationDate,pb.CancellationReason,pb.CancelledBy,
               pb.CancelledByUserId,cancelledBy.FullName AS CancelledByName,
               pb.PreviousCancellationDate,pb.PreviousCancellationReason,pb.PreviousCancelledBy,
               pb.PreviousCancelledByUserId,prevCancelledBy.FullName AS PreviousCancelledByName
        FROM prebookings p
        JOIN clients c ON c.ClientId=p.ClientId
        JOIN users u ON u.UserId=p.CreatedByUserId
        LEFT JOIN postbookings pb ON pb.PreBookingId=p.PreBookingId
        LEFT JOIN users cancelledBy ON cancelledBy.UserId=pb.CancelledByUserId
        LEFT JOIN users prevCancelledBy ON prevCancelledBy.UserId=pb.PreviousCancelledByUserId
        WHERE (:stage='' OR CASE WHEN pb.PostBookingId IS NULL THEN 'NotHandedOver'
                                 WHEN pb.CaseStatus<>'Active' THEN pb.CaseStatus
                                 ELSE pb.WorkflowStatus END=:stage)
        ORDER BY p.CreatedAt DESC,p.PreBookingId DESC;

        SELECT x.PetId,x.PreBookingId,x.PetName,x.PetType,b.BreedName,
               v.VaccineName,pv.Status
        FROM pets x
        LEFT JOIN breeds b ON b.BreedId=x.BreedId
        LEFT JOIN petvaccinations pv ON pv.PetId=x.PetId
        LEFT JOIN vaccines v ON v.VaccineId=pv.VaccineId
        ORDER BY x.PreBookingId DESC,x.PetId,v.VaccineName;

        SELECT checklist.PetId,p.PreBookingId,checklist.ChecklistItem,
               checklist.IsCollected,checklist.CollectedAt
        FROM petcollectionchecklists checklist
        JOIN pets p ON p.PetId=checklist.PetId
        ORDER BY p.PreBookingId DESC,p.PetId,checklist.ChecklistItem;

        SELECT pb.PreBookingId,j.JourneyId,j.PlannedTravelMonth,j.PlannedTravelYear,
               j.OriginAirportCode,j.FinalDestinationAirportCode,j.DestinationCity,
               j.AirWaybillNumber,j.PassengerTicketNumber,
               l.FlightLegId,l.LegNumber,l.CarrierName,l.FlightNumber,
               l.DepartureAirportCode,l.ArrivalAirportCode,l.ScheduledDepartureAt,l.ScheduledArrivalAt,
               l.PreviousScheduledDepartureAt,l.PreviousScheduledArrivalAt,l.DisruptionReason,
               (SELECT e.FlightStatus FROM flightlegstatusevents e
                WHERE e.FlightLegId=l.FlightLegId
                ORDER BY e.StatusAt DESC,e.FlightLegStatusEventId DESC LIMIT 1) AS FlightStatus,
               (SELECT tr.PickupAddress
                FROM flightdaycheckins ci JOIN airporttransfers tr ON tr.FlightDayCheckInId=ci.FlightDayCheckInId
                WHERE ci.JourneyId=j.JourneyId AND tr.PickupAddress IS NOT NULL
                ORDER BY tr.AirportTransferId LIMIT 1) AS PetPickupAddress,
               (SELECT tr.DropOffAirportCode
                FROM flightdaycheckins ci JOIN airporttransfers tr ON tr.FlightDayCheckInId=ci.FlightDayCheckInId
                WHERE ci.JourneyId=j.JourneyId AND tr.DropOffAirportCode IS NOT NULL
                ORDER BY tr.AirportTransferId LIMIT 1) AS DropOffAirportCode,
               (SELECT tr.DropOffTerminal
                FROM flightdaycheckins ci JOIN airporttransfers tr ON tr.FlightDayCheckInId=ci.FlightDayCheckInId
                WHERE ci.JourneyId=j.JourneyId AND tr.DropOffTerminal IS NOT NULL
                ORDER BY tr.AirportTransferId LIMIT 1) AS DropOffTerminal
        FROM exportjourneys j
        JOIN postbookings pb ON pb.PostBookingId=j.PostBookingId
        LEFT JOIN flightlegs l ON l.JourneyId=j.JourneyId
        ORDER BY pb.PreBookingId,j.JourneyId,l.LegNumber;
      `, { stage }));
    const recordsets = result[0] as unknown as Array<Array<Record<string, unknown>>>;
    sendSuccess(res, {
      items: recordsets[0],
      pets: recordsets[1],
      checklists: recordsets[2],
      journeys: recordsets[3],
    });
  } catch (error) {
    next(error);
  }
});

prebookingRouter.put('/:preBookingId/return', async (req, res, next) => {
  try {
    const preBookingId = idSchema.parse(req.params.preBookingId);
    const input = returnUpdateSchema.parse(req.body);
    requireVaccination(input.pets);
    const updated = await withTransaction(async (tx) => {
      const [rows] = await tx.execute(
        `SELECT p.PreBookingId,p.ClientId,p.TravelMode,
                pb.PostBookingId,pb.CaseStatus,pb.WorkflowStatus,
                fn_CaseReference(pb.PostBookingId) AS CaseRef
         FROM prebookings p
         JOIN postbookings pb ON pb.PreBookingId=p.PreBookingId
         WHERE p.PreBookingId=:preBookingId
         LIMIT 1 FOR UPDATE`,
        { preBookingId },
      );
      const record = (rows as Array<{
        PreBookingId: number;
        ClientId: number;
        TravelMode: string;
        PostBookingId: number;
        CaseStatus: string;
        WorkflowStatus: string;
        CaseRef: string;
      }>)[0];
      if (!record) {
        throw new AppError(404, 'Returned Pre-Booking not found.', 'PREBOOKING_NOT_FOUND');
      }
      if (record.CaseStatus !== 'Cancelled' || record.WorkflowStatus !== 'PendingReview') {
        throw new AppError(409, 'Only bookings returned from intake review can be updated and reassigned.', 'RETURN_NOT_PENDING');
      }
      if (input.movementDirection !== 'Export') {
        throw new AppError(422, 'Returned intake bookings assigned to Operations must keep Export movement direction.', 'EXPORT_DIRECTION_REQUIRED');
      }
      if (record.TravelMode !== input.travelMode) {
        const [journeyRows] = await tx.execute(
          'SELECT COUNT(*) AS JourneyCount FROM exportjourneys WHERE PostBookingId=:postBookingId',
          { postBookingId: record.PostBookingId },
        );
        const journeyCount = Number((journeyRows as Array<{ JourneyCount: number | string }>)[0]?.JourneyCount ?? 0);
        if (journeyCount > 0) {
          throw new AppError(409, 'Travel mode cannot change after journeys exist on this case.', 'TRAVEL_MODE_LOCKED');
        }
      }

      // Blank optional values are sent as NULL: comparing a bound parameter with '' inside a
      // prepared statement fails with a collation error (1267) on the live MariaDB.
      await tx.execute(
        `UPDATE clients
         SET ClientName=:name,
             ClientAddress=:address,
             ClientPhoneNumber=:phone,
             ClientEmail=:email,
             AddressLine1=:addressLine1,
             AddressLine2=:addressLine2,
             City=:city,
             Region=:region,
             PostalCode=:postalCode,
             CountryCode=:countryCode
         WHERE ClientId=:clientId`,
        {
          clientId: record.ClientId,
          name: input.client.name,
          address: input.client.address,
          phone: input.client.phone,
          email: input.client.email,
          addressLine1: input.client.addressLine1,
          addressLine2: input.client.addressLine2 || null,
          city: input.client.city,
          region: input.client.region || null,
          postalCode: input.client.postalCode || null,
          countryCode: input.client.countryCode,
        },
      );

      await tx.execute(
        `UPDATE prebookings
         SET MovementDirection=:movementDirection,
             TravelMode=:travelMode,
             TravelPreferences=:travelPreferences,
             NumberOfPets=:numberOfPets
         WHERE PreBookingId=:preBookingId`,
        {
          preBookingId,
          movementDirection: input.movementDirection,
          travelMode: input.travelMode,
          travelPreferences: input.travelPreferences ?? null,
          numberOfPets: input.pets.length,
        },
      );

      const [existingPetRows] = await tx.execute(
        'SELECT PetId FROM pets WHERE PreBookingId=:preBookingId ORDER BY PetId',
        { preBookingId },
      );
      const existingPetIds = new Set((existingPetRows as Array<{ PetId: number }>).map((row) => Number(row.PetId)));
      const incomingPetIds = input.pets.flatMap((pet) => pet.petId ? [pet.petId] : []);
      if (new Set(incomingPetIds).size !== incomingPetIds.length
        || incomingPetIds.some((petId) => !existingPetIds.has(petId))) {
        throw new AppError(422, 'One or more pets do not belong to this booking.', 'INVALID_PET');
      }
      const retainedPetIds = new Set(incomingPetIds);
      for (const existingPetId of existingPetIds) {
        if (retainedPetIds.has(existingPetId)) continue;
        const [journeyRef] = await tx.execute(
          'SELECT JourneyPetId FROM journeypets WHERE PetId=:petId LIMIT 1',
          { petId: existingPetId },
        );
        const [visitRef] = await tx.execute(
          'SELECT MoccaeVisitPetId FROM moccaevisitpets WHERE PetId=:petId LIMIT 1',
          { petId: existingPetId },
        );
        if ((journeyRef as unknown[]).length || (visitRef as unknown[]).length) {
          throw new AppError(409, 'A pet linked to a journey or MOCCAE visit cannot be removed.', 'PET_IN_USE');
        }
        await tx.execute('DELETE FROM petvaccinations WHERE PetId=:petId', { petId: existingPetId });
        await tx.execute('DELETE FROM petcollectionchecklists WHERE PetId=:petId', { petId: existingPetId });
        await tx.execute('DELETE FROM pets WHERE PetId=:petId AND PreBookingId=:preBookingId', {
          petId: existingPetId,
          preBookingId,
        });
      }

      for (const pet of input.pets) {
        let petId = pet.petId;
        if (petId) {
          await tx.execute(
            `UPDATE pets
             SET PetName=:petName,
                 PetType=:petType,
                 BreedId=:breedId
             WHERE PetId=:petId AND PreBookingId=:preBookingId`,
            {
              petId,
              preBookingId,
              petName: pet.petName || null,
              petType: pet.petType,
              breedId: pet.breedId,
            },
          );
        } else {
          const [insertedPet] = await tx.execute(
            `INSERT INTO pets (PreBookingId,PetType,BreedId,PetName)
             VALUES (:preBookingId,:petType,:breedId,:petName)`,
            {
              preBookingId,
              petType: pet.petType,
              breedId: pet.breedId,
              petName: pet.petName || null,
            },
          );
          petId = (insertedPet as { insertId: number }).insertId;
          await tx.execute(
            `INSERT IGNORE INTO petcollectionchecklists (PetId,ChecklistItem)
             VALUES (:petId,'Passport'),(:petId,'VaccinationRecords')`,
            { petId },
          );
        }

        const desiredVaccineNames = new Set(pet.vaccines.map((vaccine) => vaccine.name));
        const [existingVaccines] = await tx.execute(
          `SELECT pv.PetVaccinationId,v.VaccineName
           FROM petvaccinations pv
           JOIN vaccines v ON v.VaccineId=pv.VaccineId
           WHERE pv.PetId=:petId`,
          { petId },
        );
        for (const existing of existingVaccines as Array<{ PetVaccinationId: number; VaccineName: string }>) {
          if (!desiredVaccineNames.has(existing.VaccineName)) {
            await tx.execute(
              'DELETE FROM petvaccinations WHERE PetVaccinationId=:id',
              { id: existing.PetVaccinationId },
            );
          }
        }
        for (const vaccine of pet.vaccines) {
          await tx.execute(
            'INSERT IGNORE INTO vaccines (VaccineName) VALUES (:vaccineName)',
            { vaccineName: vaccine.name },
          );
          await tx.execute(
            `INSERT INTO petvaccinations (PetId,VaccineId,Status)
             SELECT :petId,VaccineId,:status
             FROM vaccines
             WHERE VaccineName=:vaccineName
             ON DUPLICATE KEY UPDATE Status=VALUES(Status)`,
            { petId, vaccineName: vaccine.name, status: vaccine.status },
          );
        }
      }

      const [reopenResult] = await tx.execute(
        `UPDATE postbookings
         SET PreviousCancellationDate=CancellationDate,
             PreviousCancellationReason=CancellationReason,
             PreviousCancelledBy=CancelledBy,
             PreviousCancelledByUserId=CancelledByUserId,
             CancellationDate=NULL,
             CancellationReason=NULL,
             CancelledBy=NULL,
             CancelledByUserId=NULL,
             CaseStatus='Active',
             WorkflowStatus='PendingReview'
         WHERE PostBookingId=:postBookingId
           AND CaseStatus='Cancelled'
           AND WorkflowStatus='PendingReview'`,
        { postBookingId: record.PostBookingId },
      );
      if (Number((reopenResult as { affectedRows: number }).affectedRows) !== 1) {
        throw new AppError(409, 'Only bookings returned from intake review can be updated and reassigned.', 'RETURN_NOT_PENDING');
      }

      const [pendingIntakeTasks] = await tx.execute(
        `SELECT TaskId FROM postbookingtasks
         WHERE PostBookingId=:postBookingId AND TaskType='Intake review' AND TaskStatus<>'Completed'
         LIMIT 1`,
        { postBookingId: record.PostBookingId },
      );
      if (!(pendingIntakeTasks as unknown[]).length) {
        await tx.execute(
          `INSERT INTO postbookingtasks (PostBookingId,TaskType,AssignedTeam,TaskStatus)
           VALUES (:postBookingId,'Intake review','PostBooking','Queued')`,
          { postBookingId: record.PostBookingId },
        );
      }

      return {
        preBookingId,
        postBookingId: record.PostBookingId,
        caseRef: record.CaseRef,
        caseStatus: 'Active',
        workflowStatus: 'PendingReview',
      };
    });
    sendSuccess(res, updated, 200, 'Pre-Booking updated and assigned to Operations');
  } catch (error) {
    next(error);
  }
});

prebookingRouter.post('/:preBookingId/promote', async (req, res, next) => {
  try {
    const preBookingId = idSchema.parse(req.params.preBookingId);
    const promoted = await withTransaction(async (tx) => {
      const [preBookings] = await tx.execute(
        `SELECT MovementDirection FROM prebookings
         WHERE PreBookingId=:preBookingId
         LIMIT 1 FOR UPDATE`,
        { preBookingId },
      );
      const preBooking = (preBookings as Array<{ MovementDirection: string }>)[0];
      if (!preBooking) throw new AppError(404, 'Pre-Booking not found.', 'PREBOOKING_NOT_FOUND');
      if (preBooking.MovementDirection !== 'Export') {
        throw new AppError(409, 'Only export Pre-Bookings can be promoted to Post-Booking.', 'PROMOTION_NOT_ALLOWED');
      }

      const [existingCases] = await tx.execute(
        'SELECT PostBookingId FROM postbookings WHERE PreBookingId=:preBookingId LIMIT 1',
        { preBookingId },
      );
      if ((existingCases as Array<{ PostBookingId: number }>).length) {
        throw new AppError(409, 'This Pre-Booking has already been promoted.', 'ALREADY_PROMOTED');
      }

      const [unvaccinatedPets] = await tx.execute(
        `SELECT x.PetId FROM pets x
         WHERE x.PreBookingId=:preBookingId AND NOT EXISTS (
           SELECT 1 FROM petvaccinations pv WHERE pv.PetId=x.PetId
         )
         LIMIT 1`,
        { preBookingId },
      );
      if ((unvaccinatedPets as unknown[]).length) {
        throw new AppError(409, VACCINATION_REQUIRED_MESSAGE, 'VACCINATION_REQUIRED');
      }

      const [inserted] = await tx.execute(
        'INSERT INTO postbookings (PreBookingId) VALUES (:preBookingId)',
        { preBookingId },
      );
      const postBookingId = (inserted as { insertId: number }).insertId;
      await tx.execute(
        `INSERT INTO postbookingtasks (PostBookingId,TaskType,AssignedTeam)
         VALUES (:postBookingId,'Intake review','PostBooking')`,
        { postBookingId },
      );
      const [references] = await tx.execute(
        'SELECT fn_CaseReference(:postBookingId) AS CaseRef',
        { postBookingId },
      );
      return {
        postBookingId,
        caseRef: (references as Array<{ CaseRef: string }>)[0]?.CaseRef,
      };
    });

    sendSuccess(res, { preBookingId, ...promoted }, 201, 'Pre-Booking promoted for intake review');
  } catch (error) {
    next(error);
  }
});

prebookingRouter.patch('/:preBookingId/pets/:petId/vaccinations', async (req, res, next) => {
  try {
    const preBookingId = idSchema.parse(req.params.preBookingId);
    const petId = idSchema.parse(req.params.petId);
    const input = vaccineUpdateSchema.parse(req.body);
    const result = await withConnection(async (db) => db.query(`
        UPDATE petvaccinations pv
        JOIN pets p ON p.PetId=pv.PetId
        JOIN vaccines v ON v.VaccineId=pv.VaccineId
        SET pv.Status=:status
        WHERE p.PreBookingId=:preBookingId
          AND p.PetId=:petId
          AND v.VaccineName=:vaccineName;
        SELECT ROW_COUNT() AS UpdatedRows;
      `, {
      preBookingId,
      petId,
      vaccineName: input.vaccineName,
      status: input.status,
    }));
    const recordsets = result[0] as unknown as Array<Array<Record<string, unknown>>>;
    if (recordsets[1]?.[0]?.UpdatedRows !== 1) {
      throw new AppError(404, 'The selected vaccine record was not found.', 'VACCINE_NOT_FOUND');
    }
    sendSuccess(res, { preBookingId, petId, vaccineName: input.vaccineName, status: input.status });
  } catch (error) {
    next(error);
  }
});

prebookingRouter.patch('/:preBookingId/pets/:petId/checklist', async (req, res, next) => {
  try {
    const preBookingId = idSchema.parse(req.params.preBookingId);
    const petId = idSchema.parse(req.params.petId);
    const input = checklistUpdateSchema.parse(req.body);
    const rows = await withConnection(async (db) => {
      const [petRows] = await db.execute(
        'SELECT PetId FROM pets WHERE PreBookingId=:preBookingId AND PetId=:petId LIMIT 1',
        { preBookingId, petId },
      );
      if (!(petRows as unknown[]).length) {
        throw new AppError(404, 'The selected pet was not found.', 'PET_NOT_FOUND');
      }
      await db.execute(
        `UPDATE petcollectionchecklists
         SET IsCollected=:collected,
             CollectedAt=IF(:collected=1,UTC_TIMESTAMP(0),NULL),
             UpdatedByUserId=:userId,
             UpdatedAt=UTC_TIMESTAMP(3)
         WHERE PetId=:petId AND ChecklistItem=:item`,
        {
          collected: input.collected ? 1 : 0,
          userId: req.authUser!.userId,
          petId,
          item: input.item,
        },
      );
      const [records] = await db.execute(
        `SELECT IsCollected,CollectedAt FROM petcollectionchecklists
         WHERE PetId=:petId AND ChecklistItem=:item`,
        { petId, item: input.item },
      );
      return records as Array<{ IsCollected: number | boolean; CollectedAt: Date | null }>;
    });
    if (!rows[0]) throw new AppError(404, 'The selected checklist item was not found.', 'CHECKLIST_ITEM_NOT_FOUND');
    sendSuccess(res, {
      preBookingId,
      petId,
      item: input.item,
      collected: Number(rows[0].IsCollected) === 1,
      collectedAt: rows[0].CollectedAt,
    });
  } catch (error) {
    next(error);
  }
});

prebookingRouter.post('/', async (req, res, next) => {
  try {
    const input = createSchema.parse(req.body);
    requireVaccination(input.pets);
    const result = await withTransaction(async (tx) => {
      const [clientInsert] = await tx.execute(
        `INSERT INTO clients (ClientName,ClientAddress,ClientPhoneNumber,ClientEmail,CreatedByUserId)
         VALUES (:name,:address,:phone,:email,:userId)`,
        {
          name: input.client.name,
          address: input.client.address,
          phone: input.client.phone,
          email: input.client.email,
          userId: req.authUser!.userId,
        },
      );
      const clientId = (clientInsert as { insertId: number }).insertId;

      const petsJson = JSON.stringify(input.pets.map((pet) => ({
        petType: pet.petType,
        breedId: pet.breedId,
        petName: pet.petName,
      })));

      const procResult = await tx.execute(
        'CALL usp_CreatePreBooking(:clientId,:createdByUserId,:movementDirection,:travelMode,:travelPreferences,:petsJson)',
        {
          clientId,
          createdByUserId: req.authUser!.userId,
          movementDirection: input.movementDirection,
          travelMode: input.travelMode,
          travelPreferences: input.travelPreferences ?? null,
          petsJson,
        },
      );
      const procRows = (procResult[0] as unknown as Array<Array<{ PreBookingId: number; PostBookingId: number | null; CaseRef: string | null }>>)[0];
      const preBookingResult = procRows[0];
      const preBookingId = preBookingResult.PreBookingId;
      // usp_CreatePreBooking adds the breed's default vaccines; only the user's own selection is kept.
      await tx.execute(
        `DELETE pv FROM petvaccinations pv
         JOIN pets p ON p.PetId=pv.PetId
         WHERE p.PreBookingId=:preBookingId`,
        { preBookingId },
      );
      const [petRows] = await tx.execute(
        'SELECT PetId FROM pets WHERE PreBookingId=:preBookingId ORDER BY PetId',
        { preBookingId },
      );
      const pets = petRows as Array<{ PetId: number }>;

      for (let index = 0; index < input.pets.length; index += 1) {
        const petRow = pets[index];
        if (!petRow) {
          throw new Error(`The database did not create pet ${index + 1} for the pre-booking.`);
        }
        await tx.execute(
          `INSERT IGNORE INTO petcollectionchecklists (PetId,ChecklistItem)
           VALUES (:petId,'Passport'),(:petId,'VaccinationRecords')`,
          { petId: petRow.PetId },
        );
        for (const vaccine of input.pets[index].vaccines) {
          await tx.execute(
            'INSERT IGNORE INTO vaccines (VaccineName) VALUES (:vaccineName)',
            { vaccineName: vaccine.name },
          );
          await tx.execute(
            `INSERT INTO petvaccinations (PetId,VaccineId,Status)
             SELECT :petId,VaccineId,:status
             FROM vaccines
             WHERE VaccineName=:vaccineName
             ON DUPLICATE KEY UPDATE Status=VALUES(Status)`,
            { petId: petRow.PetId, vaccineName: vaccine.name, status: vaccine.status },
          );
        }
      }

      return preBookingResult;
    });
    sendSuccess(res, {
      preBookingId: result.PreBookingId,
      postBookingId: result.PostBookingId,
      caseRef: result.CaseRef,
    }, 201);
  } catch (error) {
    next(error);
  }
});
