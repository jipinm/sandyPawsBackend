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

const vaccineUpdateSchema = z.object({
  vaccineName: z.string().trim().min(1).max(150),
  status: z.enum(['Unconfirmed', 'Pending', 'Completed']),
});

const checklistUpdateSchema = z.object({
  item: z.enum(['Passport', 'VaccinationRecords']),
  collected: z.boolean(),
});

const idSchema = z.coerce.number().int().positive();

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
               u.FullName AS CreatedBy,
               p.MovementDirection,p.TravelMode,p.TravelPreferences,p.NumberOfPets,p.CreatedAt,
               pb.WorkflowStatus,
               CASE WHEN pb.PostBookingId IS NULL THEN 'NotHandedOver'
                    WHEN pb.CaseStatus<>'Active' THEN pb.CaseStatus
                    ELSE pb.WorkflowStatus END AS PipelineStage,
               pb.PostBookingId,
               fn_CaseReference(pb.PostBookingId) AS CaseRef,
               pb.CaseStatus,pb.CancellationDate,pb.CancellationReason,pb.CancelledBy,
               pb.CancelledByUserId,cancelledBy.FullName AS CancelledByName
        FROM prebookings p
        JOIN clients c ON c.ClientId=p.ClientId
        JOIN users u ON u.UserId=p.CreatedByUserId
        LEFT JOIN postbookings pb ON pb.PreBookingId=p.PreBookingId
        LEFT JOIN users cancelledBy ON cancelledBy.UserId=pb.CancelledByUserId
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
