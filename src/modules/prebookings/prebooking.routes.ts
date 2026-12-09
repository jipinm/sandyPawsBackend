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

const idSchema = z.coerce.number().int().positive();

export const prebookingRouter = Router();
prebookingRouter.use(requireAuth);

prebookingRouter.get('/catalogs', async (_req, res, next) => {
  try {
    const result = await withConnection(async (db) => db.query(`
      SELECT BreedId,PetType,BreedName FROM Breeds ORDER BY PetType,BreedName;
      SELECT VaccineId,VaccineName FROM Vaccines ORDER BY VaccineName;
      SELECT b.BreedId,v.VaccineId,v.VaccineName
      FROM BreedVaccines bv
      JOIN Breeds b ON b.BreedId=bv.BreedId
      JOIN Vaccines v ON v.VaccineId=bv.VaccineId
      ORDER BY b.PetType,b.BreedName,v.VaccineName;
    `));
    const recordsets = result[0] as unknown as Array<Array<Record<string, unknown>>>;
    sendSuccess(res, {
      breeds: recordsets[0],
      vaccines: recordsets[1],
      breedVaccines: recordsets[2],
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
               CASE WHEN pb.PostBookingId IS NULL THEN 'NotHandedOver' ELSE pb.WorkflowStatus END AS PipelineStage,
               pb.PostBookingId,
               fn_CaseReference(pb.PostBookingId) AS CaseRef
        FROM PreBookings p
        JOIN Clients c ON c.ClientId=p.ClientId
        JOIN Users u ON u.UserId=p.CreatedByUserId
        LEFT JOIN PostBookings pb ON pb.PreBookingId=p.PreBookingId
        WHERE (:stage='' OR CASE WHEN pb.PostBookingId IS NULL THEN 'NotHandedOver' ELSE pb.WorkflowStatus END=:stage)
        ORDER BY p.CreatedAt DESC,p.PreBookingId DESC;

        SELECT x.PetId,x.PreBookingId,x.PetName,x.PetType,b.BreedName,
               v.VaccineName,pv.Status
        FROM Pets x
        LEFT JOIN Breeds b ON b.BreedId=x.BreedId
        LEFT JOIN PetVaccinations pv ON pv.PetId=x.PetId
        LEFT JOIN Vaccines v ON v.VaccineId=pv.VaccineId
        ORDER BY x.PreBookingId DESC,x.PetId,v.VaccineName;
      `, { stage }));
    const recordsets = result[0] as unknown as Array<Array<Record<string, unknown>>>;
    sendSuccess(res, { items: recordsets[0], pets: recordsets[1] });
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
        UPDATE PetVaccinations pv
        JOIN Pets p ON p.PetId=pv.PetId
        JOIN Vaccines v ON v.VaccineId=pv.VaccineId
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

prebookingRouter.post('/', async (req, res, next) => {
  try {
    const input = createSchema.parse(req.body);
    const result = await withTransaction(async (tx) => {
      const [clientInsert] = await tx.execute(
        `INSERT INTO Clients (ClientName,ClientAddress,ClientPhoneNumber,ClientEmail,CreatedByUserId)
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
        'SELECT PetId FROM Pets WHERE PreBookingId=:preBookingId ORDER BY PetId',
        { preBookingId },
      );
      const pets = petRows as Array<{ PetId: number }>;

      for (let index = 0; index < input.pets.length; index += 1) {
        const petRow = pets[index];
        if (!petRow) {
          throw new Error(`The database did not create pet ${index + 1} for the pre-booking.`);
        }
        for (const vaccine of input.pets[index].vaccines) {
          await tx.execute(
            'INSERT IGNORE INTO Vaccines (VaccineName) VALUES (:vaccineName)',
            { vaccineName: vaccine.name },
          );
          await tx.execute(
            `INSERT INTO PetVaccinations (PetId,VaccineId,Status)
             SELECT :petId,VaccineId,:status
             FROM Vaccines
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
