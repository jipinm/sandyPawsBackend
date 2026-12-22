import { Router } from 'express';
import z from 'zod';
import { sql, withConnection, type DbPool } from '../../shared/db/pool.js';
import { AppError } from '../../shared/errors/AppError.js';
import { requireAuth, requireRole } from '../../shared/middleware/auth.js';
import { sendSuccess } from '../../shared/http/response.js';
import { temporaryLegNumbers } from './flightLegOrder.js';

const idSchema = z.coerce.number().int().positive();
const dateSchema = z.string().max(40).optional().default('');
const text = (max: number) => z.string().max(max).optional().default('');
const flightLookupSchema = z.object({
  mode: z.enum(['cabin', 'baggage', 'cargo', 'jet']),
  reference: z.string().trim().min(1).max(50),
  origin: z.string().trim().regex(/^[A-Za-z]{3}$/).optional().default(''),
  destination: z.string().trim().regex(/^[A-Za-z]{3}$/).optional().default(''),
  departureDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().default(''),
});

const outcomeSchema = z.object({
  approval: z.enum(['Pending', 'Approved', 'Not approved']),
  inspected: dateSchema,
  decision: dateSchema,
  inspectionNotes: text(500),
});

const taskSchema = z.object({
  id: idSchema.optional(),
  type: z.string().trim().min(1).max(60),
  team: z.enum(['Post-Booking', 'Accounts', 'Information Gathering', 'Ground Logistics']),
  flightLegId: z.union([idSchema, z.literal('')]).optional().default(''),
  assignee: text(20),
  status: z.enum(['Queued', 'Assigned', 'In progress', 'Completed', 'Reassigned']),
  started: dateSchema,
  completed: dateSchema,
  assignedAt: dateSchema,
});

const receiverSchema = z.object({
  choice: z.enum(['Client pickup', 'Agent pickup']),
  agent: text(20),
  status: z.enum(['Pending', 'Confirmed', 'Unavailable']),
  respondedAt: dateSchema,
  responseFor: dateSchema,
  departureStatus: z.enum(['Pending', 'Confirmed', 'Unavailable']),
  notifiedAt: dateSchema,
  availability: text(500),
});

const checkinSchema = z.object({
  confirmation: z.enum(['Pending', 'Confirmed', 'Declined']),
  confirmedAt: dateSchema,
  assistance: z.enum(['', 'Yes', 'No']),
  taxi: z.enum(['', 'Yes', 'No']),
  cargoChoice: z.enum(['', 'SandyPaws pickup', 'Client self-check-in']),
  task: text(20),
  pickupAt: dateSchema,
  pickup: text(500),
  terminal: text(100),
  travellers: text(5),
  luggage: text(5),
  transferPets: z.array(z.string().max(20)),
  crate: z.record(z.string(), text(100)),
});

const legSchema = z.object({
  id: idSchema.optional(),
  flight: text(30),
  carrier: text(100),
  from: z.string().trim().length(3),
  to: z.string().trim().length(3),
  depart: dateSchema,
  arrive: dateSchema,
  flightStatus: z.enum(['', 'OnSchedule', 'Delayed']).optional().default(''),
  disruptionReason: text(500),
});

const journeySchema = z.object({
  id: idSchema.optional(),
  pets: z.array(z.string().max(20)),
  booked: z.boolean(),
  month: text(7),
  country: text(2),
  city: text(100),
  zone: text(100),
  origin: text(3),
  destination: text(3),
  awb: text(50),
  ticket: text(50),
  cargoType: z.union([z.literal(''), z.literal('Commercial'), z.literal('NonCommercial')]).optional().default(''),
  vehicle: text(50),
  roadOrigin: text(500),
  roadDestination: text(500),
  roadDepart: dateSchema,
  roadArrive: dateSchema,
  flight: text(30),
  carrier: text(100),
  departure: dateSchema,
  arrival: dateSchema,
  legs: z.array(legSchema),
  receiver: receiverSchema.nullable().optional(),
  checkin: checkinSchema.nullable().optional(),
});

const visitSchema = z.object({
  id: idSchema.optional(),
  arrangement: z.enum(['PRO Pickup', 'Client visit']),
  confirmation: z.enum(['Pending', 'Confirmed', 'Declined']),
  appointment: dateSchema,
  task: text(20),
  pickedUp: dateSchema,
  returned: dateSchema,
  arrived: dateSchema,
  exited: dateSchema,
  sameAddress: z.boolean().optional().default(false),
  pickup: text(500),
  returnAddress: text(500),
  pets: z.record(z.string(), outcomeSchema),
});

const petSchema = z.object({
  id: idSchema,
  name: text(150),
  type: z.string().max(50),
  breed: text(100),
});

const caseSchema = z.object({
  id: z.string().min(1),
  postBookingId: idSchema,
  preBookingId: idSchema,
  clientId: idSchema,
  mode: z.enum(['cabin', 'baggage', 'cargo', 'jet', 'land']),
  pets: z.array(petSchema),
  journeys: z.array(journeySchema),
  visits: z.array(visitSchema),
  tasks: z.array(taskSchema),
});

const moduleSchema = z.enum(['journey', 'moccae', 'checkin', 'receiver', 'tasks']);
const moduleBodySchema = z.object({ caseItem: caseSchema });
const cancellationSchema = z.object({
  reason: z.string().trim().min(1).max(500),
  cancelledBy: z.enum([
    'cancelled_by_client',
    'cancelled_by_flight',
    'cancelled_by_operations',
    'cancelled_by_other',
  ]),
});

const TEAM_CODES: Record<string, string> = {
  'Post-Booking': 'PostBooking',
  Accounts: 'Accounts',
  'Information Gathering': 'InformationGathering',
  'Ground Logistics': 'GroundLogistics',
};

type MariaDbTransaction = InstanceType<typeof sql.Transaction>;

const asDate = (value: string | null | undefined) => {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new AppError(422, 'Enter a valid date and time.', 'INVALID_DATE');
  return date;
};

const asCount = (value: string) => {
  if (!value) return null;
  const count = Number(value);
  if (!Number.isInteger(count) || count < 0 || count > 32767) {
    throw new AppError(422, 'Enter a valid non-negative count.', 'INVALID_COUNT');
  }
  return count;
};

async function inTransaction<T>(db: DbPool, operation: (tx: MariaDbTransaction) => Promise<T>) {
  const tx = new sql.Transaction(db);
  await tx.begin();
  try {
    const result = await operation(tx);
    await tx.commit();
    return result;
  } catch (error) {
    try {
      await tx.rollback();
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], 'The Post-Booking transaction and rollback both failed.');
    }
    throw error;
  }
}

async function ensureActiveCase(tx: MariaDbTransaction, postBookingId: number) {
  const result = await new sql.Request(tx)
    .input('PostBookingId', sql.Int, postBookingId)
    .query('SELECT WorkflowStatus,CaseStatus FROM PostBookings WHERE PostBookingId=@PostBookingId');
  const row = result.recordset[0];
  if (!row) throw new AppError(404, 'Post-Booking case not found.', 'POSTBOOKING_NOT_FOUND');
  if (row.CaseStatus !== 'Active') {
    throw new AppError(409, 'Completed or cancelled cases cannot be changed.', 'CASE_TERMINAL');
  }
  if (row.WorkflowStatus !== 'OperationsActive') {
    throw new AppError(409, 'Operations modules are available after down payment confirmation.', 'CASE_NOT_ACTIVE');
  }
}

function petIdAt(caseItem: z.infer<typeof caseSchema>, index: string) {
  const pet = caseItem.pets[Number(index)];
  if (!pet) throw new AppError(422, 'Select a pet from this case.', 'INVALID_PET');
  return pet.id;
}

async function saveJourneys(
  tx: MariaDbTransaction,
  postBookingId: number,
  userId: number,
  caseItem: z.infer<typeof caseSchema>,
) {
  for (const journey of caseItem.journeys) {
    const isLand = caseItem.mode === 'land';
    const monthParts = journey.month ? journey.month.split('-').map(Number) : [];
    if (journey.month && (monthParts.length !== 2 || monthParts[0] < 2000 || monthParts[0] > 2100 || monthParts[1] < 1 || monthParts[1] > 12)) {
      throw new AppError(422, 'Enter a valid planned travel month.', 'INVALID_TRAVEL_MONTH');
    }
    const isBooked = !isLand && journey.booked;
    if (isLand && journey.legs.length) {
      throw new AppError(422, 'Land journeys cannot contain flight legs.', 'LAND_FLIGHT_LEG_UNSUPPORTED');
    }
    if (!isLand && (!journey.country || !journey.city || !journey.origin || !journey.destination)) {
      throw new AppError(422, 'Enter the destination and airport details for the air journey.', 'JOURNEY_ROUTE_REQUIRED');
    }
    if (!isLand && !isBooked && !monthParts.length) {
      throw new AppError(422, 'Enter the planned travel month for an unbooked journey.', 'TRAVEL_MONTH_REQUIRED');
    }
    if (isBooked) {
      if (!journey.legs.length) {
        throw new AppError(422, 'Add at least one flight leg.', 'FLIGHT_DETAILS_REQUIRED');
      }
      if (journey.legs.length > 32_767) {
        throw new AppError(422, 'The journey exceeds the supported number of flight legs.', 'FLIGHT_LEG_LIMIT');
      }
      if (journey.legs[0].from.toUpperCase() !== journey.origin.toUpperCase()
        || journey.legs.at(-1)!.to.toUpperCase() !== journey.destination.toUpperCase()) {
        throw new AppError(422, 'Flight legs must match the journey origin and destination.', 'FLIGHT_ROUTE_MISMATCH');
      }
      for (let index = 0; index < journey.legs.length; index += 1) {
        const leg = journey.legs[index];
        if (!leg.flight || !leg.carrier || !leg.depart || !leg.arrive) {
          throw new AppError(422, `Complete all fields for flight leg ${index + 1}.`, 'FLIGHT_DETAILS_REQUIRED');
        }
        if (leg.from.toUpperCase() === leg.to.toUpperCase()) {
          throw new AppError(422, `Flight leg ${index + 1} must use different airports.`, 'FLIGHT_AIRPORTS_MATCH');
        }
        const departure = asDate(leg.depart)!;
        const arrival = asDate(leg.arrive)!;
        if (arrival <= departure) {
          throw new AppError(422, `Scheduled arrival must be after departure for flight leg ${index + 1}.`, 'FLIGHT_TIME_ORDER');
        }
        const previous = journey.legs[index - 1];
        if (previous) {
          if (previous.to.toUpperCase() !== leg.from.toUpperCase()) {
            throw new AppError(422, `Flight leg ${index + 1} must connect to the previous leg.`, 'FLIGHT_LEG_GAP');
          }
          if (departure < asDate(previous.arrive)!) {
            throw new AppError(422, `Flight leg ${index + 1} cannot depart before the previous leg arrives.`, 'FLIGHT_LEG_TIME_ORDER');
          }
        }
      }
    } else if (journey.legs.length) {
      throw new AppError(422, 'Remove flight legs before saving an unbooked journey.', 'UNBOOKED_FLIGHT_LEG');
    }
    if (isLand && journey.roadDepart && journey.roadArrive && asDate(journey.roadArrive)! < asDate(journey.roadDepart)!) {
      throw new AppError(422, 'Arrival time must not precede departure time.', 'LAND_TIME_ORDER');
    }
    const journeyRequest = new sql.Request(tx)
      .input('PostBookingId', sql.Int, postBookingId)
      .input('PlannedTravelMonth', sql.TinyInt, !isLand && !isBooked && monthParts.length ? monthParts[1] : null)
      .input('PlannedTravelYear', sql.SmallInt, !isLand && !isBooked && monthParts.length ? monthParts[0] : null)
      .input('OriginAirportCode', sql.Char(3), isLand ? null : journey.origin.toUpperCase() || null)
      .input('FinalDestinationAirportCode', sql.Char(3), isLand ? null : journey.destination.toUpperCase() || null)
      .input('DestinationCountryCode', sql.Char(2), isLand ? null : journey.country.toUpperCase() || null)
      .input('DestinationCity', sql.NVarChar(100), isLand ? null : journey.city || null)
      .input('DestinationTimeZone', sql.NVarChar(100), isLand ? null : journey.zone || null)
      .input('PassengerTicketNumber', sql.NVarChar(50), ['cabin', 'baggage'].includes(caseItem.mode) ? journey.ticket || null : null)
      .input('AirWaybillNumber', sql.NVarChar(50), ['cargo', 'jet'].includes(caseItem.mode) ? journey.awb || null : null)
      .input('CargoFlightType', sql.VarChar(20), caseItem.mode === 'cargo' ? journey.cargoType || null : null)
      .input('LandVehicleType', sql.NVarChar(50), isLand ? journey.vehicle || null : null);
    let journeyId: number;
    if (journey.id) {
      journeyRequest.input('JourneyIdParam', sql.Int, journey.id);
      const result = await journeyRequest.query(`
        UPDATE ExportJourneys
        SET PlannedTravelMonth=:PlannedTravelMonth,PlannedTravelYear=:PlannedTravelYear,
            OriginAirportCode=:OriginAirportCode,FinalDestinationAirportCode=:FinalDestinationAirportCode,
            DestinationCountryCode=:DestinationCountryCode,DestinationCity=:DestinationCity,
            DestinationTimeZone=:DestinationTimeZone,PassengerTicketNumber=:PassengerTicketNumber,
            AirWaybillNumber=:AirWaybillNumber,CargoFlightType=:CargoFlightType,LandVehicleType=:LandVehicleType
        WHERE JourneyId=:JourneyIdParam AND PostBookingId=:PostBookingId;
      `.replace(':JourneyIdParam', ':JourneyIdParam'));
      journeyId = journey.id;
      void result;
    } else {
      journeyRequest.input('JourneyIdParam', sql.Int, null);
      const result = await journeyRequest.query(`
        INSERT INTO ExportJourneys
          (PostBookingId,PlannedTravelMonth,PlannedTravelYear,OriginAirportCode,FinalDestinationAirportCode,
           DestinationCountryCode,DestinationCity,DestinationTimeZone,PassengerTicketNumber,AirWaybillNumber,
           CargoFlightType,LandVehicleType)
        VALUES
          (:PostBookingId,:PlannedTravelMonth,:PlannedTravelYear,:OriginAirportCode,:FinalDestinationAirportCode,
           :DestinationCountryCode,:DestinationCity,:DestinationTimeZone,:PassengerTicketNumber,:AirWaybillNumber,
           :CargoFlightType,:LandVehicleType);
      `);
      journeyId = result.recordset[0]?.insertId as number;
    }
    const desiredPetIds = [...new Set(journey.pets.map((index) => petIdAt(caseItem, index)))];
    if (!desiredPetIds.length) throw new AppError(422, 'Select at least one pet for each journey.', 'JOURNEY_NEEDS_PET');
    const existingPets = await new sql.Request(tx)
      .input('JourneyId', sql.Int, journeyId)
      .query('SELECT JourneyPetId,PetId FROM JourneyPets WHERE JourneyId=@JourneyId');
    for (const current of existingPets.recordset as Array<{ JourneyPetId: number; PetId: number }>) {
      if (desiredPetIds.includes(current.PetId)) continue;
      const transfer = await new sql.Request(tx)
        .input('JourneyPetId', sql.Int, current.JourneyPetId)
        .query('SELECT AirportTransferPetId FROM AirportTransferPets WHERE JourneyPetId=@JourneyPetId LIMIT 1');
      if (transfer.recordset.length) {
        throw new AppError(409, 'A pet assigned to an airport transfer cannot be removed from its journey.', 'PET_ON_TRANSFER');
      }
      await new sql.Request(tx)
        .input('JourneyPetId', sql.Int, current.JourneyPetId)
        .query('DELETE FROM JourneyPets WHERE JourneyPetId=@JourneyPetId');
    }
    for (const petId of desiredPetIds) {
      await new sql.Request(tx)
        .input('JourneyId', sql.Int, journeyId)
        .input('PetId', sql.Int, petId)
        .query(`
          INSERT IGNORE INTO JourneyPets (JourneyId,PetId) VALUES (:JourneyId,:PetId);
        `);
    }

    const existingLegs = await new sql.Request(tx)
      .input('JourneyId', sql.Int, journeyId)
      .query(`
        SELECT l.FlightLegId,l.LegNumber,l.ScheduledDepartureAt,l.ScheduledArrivalAt,
               (SELECT e.FlightStatus FROM FlightLegStatusEvents e
                WHERE e.FlightLegId=l.FlightLegId
                ORDER BY e.StatusAt DESC,e.FlightLegStatusEventId DESC LIMIT 1) AS FlightStatus
        FROM FlightLegs l WHERE l.JourneyId=@JourneyId
      `);
    const storedLegs = existingLegs.recordset as Array<{
      FlightLegId: number;
      LegNumber: number;
      ScheduledDepartureAt: Date | null;
      ScheduledArrivalAt: Date | null;
      FlightStatus: string | null;
    }>;
    const incomingLegIds = journey.legs.flatMap((leg) => leg.id ? [leg.id] : []);
    const retainedLegIds = new Set(incomingLegIds);
    if (retainedLegIds.size !== incomingLegIds.length) {
      throw new AppError(422, 'A flight leg may only appear once in the saved journey.', 'DUPLICATE_FLIGHT_LEG');
    }
    const storedLegIds = new Set(storedLegs.map((leg) => leg.FlightLegId));
    if (incomingLegIds.some((id) => !storedLegIds.has(id))) {
      throw new AppError(422, 'A flight leg does not belong to this journey.', 'INVALID_FLIGHT_LEG');
    }
    const removedLegs = storedLegs.filter((leg) => !retainedLegIds.has(leg.FlightLegId));
    for (const existing of removedLegs) {
      const linkedTask = await new sql.Request(tx)
        .input('FlightLegId', sql.Int, existing.FlightLegId)
        .query('SELECT TaskId FROM PostBookingTasks WHERE FlightLegId=@FlightLegId LIMIT 1');
      if (linkedTask.recordset.length) {
        throw new AppError(409, 'A flight leg with linked follow-up tasks cannot be removed.', 'FLIGHT_LEG_HAS_TASKS');
      }
      const status = await new sql.Request(tx)
        .input('FlightLegId', sql.Int, existing.FlightLegId)
        .query('SELECT FlightLegStatusEventId FROM FlightLegStatusEvents WHERE FlightLegId=@FlightLegId LIMIT 1');
      if (status.recordset.length) {
        throw new AppError(409, 'A flight leg with status history cannot be removed.', 'FLIGHT_LEG_HAS_STATUS_HISTORY');
      }
      await new sql.Request(tx)
        .input('FlightLegId', sql.Int, existing.FlightLegId)
        .query('DELETE FROM FlightLegs WHERE FlightLegId=@FlightLegId');
    }

    const retainedLegs = storedLegs.filter((leg) => retainedLegIds.has(leg.FlightLegId));
    const temporaryNumbers = temporaryLegNumbers(
      retainedLegs.map((leg) => leg.LegNumber),
      journey.legs.length,
      retainedLegs.length,
    );
    if (!temporaryNumbers) {
      throw new AppError(422, 'The flight legs cannot be reordered within the database leg-number limit.', 'FLIGHT_LEG_ORDER_LIMIT');
    }
    for (let index = 0; index < retainedLegs.length; index += 1) {
      await new sql.Request(tx)
        .input('FlightLegId', sql.Int, retainedLegs[index].FlightLegId)
        .input('JourneyId', sql.Int, journeyId)
        .input('LegNumber', sql.SmallInt, temporaryNumbers[index])
        .query(`
          UPDATE FlightLegs SET LegNumber=:LegNumber
          WHERE FlightLegId=:FlightLegId AND JourneyId=:JourneyId;
        `);
    }

    for (let index = 0; index < journey.legs.length; index += 1) {
      const leg = journey.legs[index];
      const stored = leg.id ? storedLegs.find((existing) => existing.FlightLegId === leg.id) : undefined;
      const depart = asDate(leg.depart);
      const arrive = asDate(leg.arrive);
      const scheduleChanged = Boolean(stored && (
        new Date(stored.ScheduledDepartureAt ?? 0).getTime() !== new Date(depart ?? 0).getTime()
        || new Date(stored.ScheduledArrivalAt ?? 0).getTime() !== new Date(arrive ?? 0).getTime()
      ));
      if ((leg.flightStatus === 'Delayed' || scheduleChanged) && !leg.disruptionReason.trim()) {
        throw new AppError(422, 'Enter a disruption reason for delayed or rescheduled flights.', 'DISRUPTION_REASON_REQUIRED');
      }
      const legRequest = new sql.Request(tx)
        .input('FlightLegId', sql.Int, leg.id ?? null)
        .input('JourneyId', sql.Int, journeyId)
        .input('LegNumber', sql.SmallInt, index + 1)
        .input('CarrierName', sql.NVarChar(100), leg.carrier || null)
        .input('FlightNumber', sql.NVarChar(30), leg.flight || null)
        .input('DepartureAirportCode', sql.Char(3), leg.from.toUpperCase())
        .input('ArrivalAirportCode', sql.Char(3), leg.to.toUpperCase())
        .input('ScheduledDepartureAt', sql.DateTimeOffset(0), depart)
        .input('ScheduledArrivalAt', sql.DateTimeOffset(0), arrive)
        .input('DisruptionReason', sql.NVarChar(500), leg.disruptionReason.trim() || null);
      let savedFlightLegId = leg.id;
      if (leg.id) {
        await legRequest.query(`
          UPDATE FlightLegs
          SET LegNumber=:LegNumber,CarrierName=:CarrierName,FlightNumber=:FlightNumber,
              DepartureAirportCode=:DepartureAirportCode,ArrivalAirportCode=:ArrivalAirportCode,
              PreviousScheduledDepartureAt=CASE
                WHEN NOT (ScheduledDepartureAt <=> :ScheduledDepartureAt) THEN ScheduledDepartureAt
                ELSE PreviousScheduledDepartureAt END,
              PreviousScheduledArrivalAt=CASE
                WHEN NOT (ScheduledArrivalAt <=> :ScheduledArrivalAt) THEN ScheduledArrivalAt
                ELSE PreviousScheduledArrivalAt END,
              ScheduledDepartureAt=:ScheduledDepartureAt,ScheduledArrivalAt=:ScheduledArrivalAt,
              DisruptionReason=:DisruptionReason
          WHERE FlightLegId=:FlightLegId AND JourneyId=:JourneyId;
        `);
      } else {
        const insertedLeg = await legRequest.query(`
          INSERT INTO FlightLegs
            (JourneyId,LegNumber,CarrierName,FlightNumber,DepartureAirportCode,ArrivalAirportCode,ScheduledDepartureAt,ScheduledArrivalAt)
          VALUES
            (:JourneyId,:LegNumber,:CarrierName,:FlightNumber,:DepartureAirportCode,:ArrivalAirportCode,:ScheduledDepartureAt,:ScheduledArrivalAt);
        `);
        savedFlightLegId = insertedLeg.recordset[0]?.insertId as number;
      }
      if (leg.flightStatus && leg.flightStatus !== (stored?.FlightStatus ?? null)) {
        if (!savedFlightLegId) throw new Error('The saved flight leg did not return an ID.');
        await new sql.Request(tx)
          .input('FlightLegId', sql.Int, savedFlightLegId)
          .input('FlightStatus', sql.VarChar(30), leg.flightStatus)
          .input('RecordedByUserId', sql.Int, userId)
          .query(`
            INSERT INTO FlightLegStatusEvents (FlightLegId,FlightStatus,StatusAt,Source,RecordedByUserId)
            VALUES (:FlightLegId,:FlightStatus,UTC_TIMESTAMP(0),'Operator',:RecordedByUserId);
          `);
      }
    }

    if (isLand) {
      const landRequest = new sql.Request(tx)
        .input('JourneyId', sql.Int, journeyId)
        .input('DepartureLocation', sql.NVarChar(500), journey.roadOrigin || null)
        .input('ArrivalLocation', sql.NVarChar(500), journey.roadDestination || null)
        .input('ScheduledDepartureAt', sql.DateTimeOffset(0), asDate(journey.roadDepart))
        .input('ScheduledArrivalAt', sql.DateTimeOffset(0), asDate(journey.roadArrive));
      await landRequest.query(`
        INSERT INTO LandTransportDetails
          (JourneyId,DepartureLocation,ArrivalLocation,ScheduledDepartureAt,ScheduledArrivalAt)
        VALUES
          (:JourneyId,:DepartureLocation,:ArrivalLocation,:ScheduledDepartureAt,:ScheduledArrivalAt)
        ON DUPLICATE KEY UPDATE
          DepartureLocation=VALUES(DepartureLocation),ArrivalLocation=VALUES(ArrivalLocation),
          ScheduledDepartureAt=VALUES(ScheduledDepartureAt),ScheduledArrivalAt=VALUES(ScheduledArrivalAt);
      `);
    }
  }
}

async function saveVisits(tx: MariaDbTransaction, postBookingId: number, caseItem: z.infer<typeof caseSchema>) {
  for (const visit of caseItem.visits) {
    const arrangement = visit.arrangement === 'PRO Pickup' ? 'SandyPawsTaxi' : 'ClientOfficeVisit';
    if (arrangement === 'SandyPawsTaxi' && visit.pickedUp && !visit.task) {
      throw new AppError(422, 'Select a Ground Logistics task before recording the pet pickup time.', 'MOCCAE_TASK_REQUIRED');
    }
    if (arrangement === 'SandyPawsTaxi' && visit.pickedUp && visit.returned
      && asDate(visit.returned)! < asDate(visit.pickedUp)!) {
      throw new AppError(422, 'Pet return time must not precede pickup time.', 'MOCCAE_TIME_ORDER');
    }
    if (arrangement === 'ClientOfficeVisit' && visit.arrived && visit.exited
      && asDate(visit.exited)! < asDate(visit.arrived)!) {
      throw new AppError(422, 'Client exit time must not precede arrival time.', 'MOCCAE_TIME_ORDER');
    }
    const visitRequest = new sql.Request(tx)
      .input('PostBookingId', sql.Int, postBookingId)
      .input('TaskId', sql.Int, visit.task ? Number(visit.task) : null)
      .input('VisitArrangement', sql.VarChar(25), arrangement)
      .input('ClientConfirmationStatus', sql.VarChar(20), visit.confirmation)
      .input('ScheduledAt', sql.DateTimeOffset(0), asDate(visit.appointment))
      .input('PickupAddress', sql.NVarChar(500), arrangement === 'SandyPawsTaxi' ? visit.pickup.trim() || null : null)
      .input('ReturnAddress', sql.NVarChar(500), arrangement === 'SandyPawsTaxi' ? visit.returnAddress.trim() || null : null)
      .input('ActualPetPickupAt', sql.DateTimeOffset(0), arrangement === 'SandyPawsTaxi' ? asDate(visit.pickedUp) : null)
      .input('ActualPetReturnedAt', sql.DateTimeOffset(0), arrangement === 'SandyPawsTaxi' ? asDate(visit.returned) : null)
      .input('ClientArrivedAt', sql.DateTimeOffset(0), arrangement === 'ClientOfficeVisit' ? asDate(visit.arrived) : null)
      .input('ClientExitedAt', sql.DateTimeOffset(0), arrangement === 'ClientOfficeVisit' ? asDate(visit.exited) : null);
    let visitId: number;
    if (visit.id) {
      visitRequest.input('MoccaeVisitIdParam', sql.Int, visit.id);
      await visitRequest.query(`
        UPDATE MoccaeVisits
        SET TaskId=:TaskId,VisitArrangement=:VisitArrangement,ClientConfirmationStatus=:ClientConfirmationStatus,
            ScheduledAt=:ScheduledAt,PickupAddress=:PickupAddress,ReturnAddress=:ReturnAddress,
            ActualPetPickupAt=:ActualPetPickupAt,ActualPetReturnedAt=:ActualPetReturnedAt,
            ClientArrivedAt=:ClientArrivedAt,ClientExitedAt=:ClientExitedAt
        WHERE MoccaeVisitId=:MoccaeVisitIdParam AND PostBookingId=:PostBookingId;
      `);
      visitId = visit.id;
    } else {
      const visitResult = await visitRequest.query(`
        INSERT INTO MoccaeVisits
          (PostBookingId,TaskId,VisitArrangement,ClientConfirmationStatus,ScheduledAt,PickupAddress,ReturnAddress,
           ActualPetPickupAt,ActualPetReturnedAt,ClientArrivedAt,ClientExitedAt)
        VALUES
          (:PostBookingId,:TaskId,:VisitArrangement,:ClientConfirmationStatus,:ScheduledAt,:PickupAddress,:ReturnAddress,
           :ActualPetPickupAt,:ActualPetReturnedAt,:ClientArrivedAt,:ClientExitedAt);
      `);
      visitId = visitResult.recordset[0]?.insertId as number;
    }
    const desired = Object.entries(visit.pets)
      .map(([index, outcome]) => ({ petId: petIdAt(caseItem, index), outcome }));
    const existing = await new sql.Request(tx)
      .input('MoccaeVisitId', sql.Int, visitId)
      .query('SELECT MoccaeVisitPetId,PetId FROM MoccaeVisitPets WHERE MoccaeVisitId=@MoccaeVisitId');
    for (const current of existing.recordset as Array<{ MoccaeVisitPetId: number; PetId: number }>) {
      if (!desired.some((item) => item.petId === current.PetId)) {
        await new sql.Request(tx)
          .input('MoccaeVisitPetId', sql.Int, current.MoccaeVisitPetId)
          .query('DELETE FROM MoccaeVisitPets WHERE MoccaeVisitPetId=@MoccaeVisitPetId');
      }
    }
    for (const { petId, outcome } of desired) {
      const approval = outcome.approval === 'Not approved' ? 'NotApproved' : outcome.approval;
      const decision = approval === 'Pending' ? null : asDate(outcome.decision);
      if (approval !== 'Pending' && !decision) {
        throw new AppError(422, 'Enter a decision time for each pet with an approval decision.', 'DECISION_TIME_REQUIRED');
      }
      await new sql.Request(tx)
        .input('MoccaeVisitId', sql.Int, visitId)
        .input('PetId', sql.Int, petId)
        .input('InspectionCompletedAt', sql.DateTimeOffset(0), asDate(outcome.inspected))
        .input('ApprovalStatus', sql.VarChar(20), approval)
        .input('DecisionAt', sql.DateTimeOffset(0), decision)
        .input('Notes', sql.NVarChar(500), outcome.inspectionNotes || null)
        .query(`
          INSERT INTO MoccaeVisitPets
            (MoccaeVisitId,PetId,InspectionCompletedAt,ApprovalStatus,DecisionAt,Notes)
          VALUES
            (:MoccaeVisitId,:PetId,:InspectionCompletedAt,:ApprovalStatus,:DecisionAt,:Notes)
          ON DUPLICATE KEY UPDATE
            InspectionCompletedAt=VALUES(InspectionCompletedAt),ApprovalStatus=VALUES(ApprovalStatus),
            DecisionAt=VALUES(DecisionAt),Notes=VALUES(Notes);
        `);
    }
  }
}

async function saveCheckins(tx: MariaDbTransaction, caseItem: z.infer<typeof caseSchema>) {
  for (const journey of caseItem.journeys) {
    const checkin = journey.checkin;
    if (!checkin) continue;
    if (caseItem.mode === 'land') throw new AppError(422, 'Flight-day check-in is not available for land journeys.', 'LAND_CHECKIN_UNSUPPORTED');
    if (!journey.id) throw new AppError(422, 'Save the journey before recording its flight-day check-in.', 'JOURNEY_ID_REQUIRED');
    if (checkin.confirmation === 'Confirmed' && !checkin.confirmedAt) {
      throw new AppError(422, 'Enter when the client confirmed the flight-day arrangements.', 'CHECKIN_CONFIRMATION_TIME_REQUIRED');
    }
    const checkinRequest = new sql.Request(tx)
      .input('JourneyId', sql.Int, journey.id)
      .input('ClientConfirmationStatus', sql.VarChar(20), checkin.confirmation)
      .input('ClientConfirmedAt', sql.DateTimeOffset(0), asDate(checkin.confirmedAt))
      .input('AirportAssistanceRequired', sql.Bit, checkin.assistance ? checkin.assistance === 'Yes' : null)
      .input('TaxiRequired', sql.Bit, checkin.taxi ? checkin.taxi === 'Yes' : null)
      .input('CargoCheckInChoice', sql.VarChar(25), checkin.cargoChoice === 'SandyPaws pickup'
        ? 'SandyPawsPickup'
        : checkin.cargoChoice === 'Client self-check-in'
          ? 'ClientSelfCheckIn'
          : null);
    await checkinRequest.query(`
      INSERT INTO FlightDayCheckIns
        (JourneyId,ClientConfirmationStatus,ClientConfirmedAt,AirportAssistanceRequired,TaxiRequired,CargoCheckInChoice)
      VALUES
        (:JourneyId,:ClientConfirmationStatus,:ClientConfirmedAt,:AirportAssistanceRequired,:TaxiRequired,:CargoCheckInChoice)
      ON DUPLICATE KEY UPDATE
        ClientConfirmationStatus=VALUES(ClientConfirmationStatus),ClientConfirmedAt=VALUES(ClientConfirmedAt),
        AirportAssistanceRequired=VALUES(AirportAssistanceRequired),TaxiRequired=VALUES(TaxiRequired),
        CargoCheckInChoice=VALUES(CargoCheckInChoice);
    `);
    const checkinResult = await checkinRequest.query(
      'SELECT FlightDayCheckInId FROM FlightDayCheckIns WHERE JourneyId=:JourneyId',
    );
    const checkinId = checkinResult.recordset[0]?.FlightDayCheckInId as number | undefined;
    if (!checkinId) throw new Error('The flight-day check-in was not saved.');

    const hasTransfer = caseItem.mode === 'cargo'
      ? checkin.cargoChoice === 'SandyPaws pickup'
      : checkin.taxi === 'Yes';
    const existingTransfers = await new sql.Request(tx)
      .input('FlightDayCheckInId', sql.Int, checkinId)
      .query('SELECT AirportTransferId FROM AirportTransfers WHERE FlightDayCheckInId=@FlightDayCheckInId');
    if (!hasTransfer) {
      for (const transfer of existingTransfers.recordset as Array<{ AirportTransferId: number }>) {
        await new sql.Request(tx)
          .input('AirportTransferId', sql.Int, transfer.AirportTransferId)
          .query(`
            DELETE FROM AirportTransferPets WHERE AirportTransferId=@AirportTransferId;
            DELETE FROM AirportTransfers WHERE AirportTransferId=@AirportTransferId;
          `);
      }
      continue;
    }
    if (!journey.origin || !checkin.pickup.trim()) {
      throw new AppError(422, 'Enter a pickup address and departure airport for the transfer.', 'TRANSFER_DETAILS_REQUIRED');
    }
    if (!checkin.pickupAt) {
      throw new AppError(422, 'Enter the scheduled pickup time for the transfer.', 'TRANSFER_PICKUP_TIME_REQUIRED');
    }
    if (caseItem.mode === 'cargo' && !checkin.task) {
      throw new AppError(422, 'Assign a Ground Logistics task for cargo pickup.', 'CARGO_TASK_REQUIRED');
    }
    const transferType = caseItem.mode === 'cargo' ? 'CargoPetPickup' : 'PassengerTaxi';
    const existingTransferId = existingTransfers.recordset[0]?.AirportTransferId as number | undefined;
    const transferRequest = new sql.Request(tx)
      .input('FlightDayCheckInId', sql.Int, checkinId)
      .input('TransferType', sql.VarChar(25), transferType)
      .input('TaskId', sql.Int, checkin.task ? Number(checkin.task) : null)
      .input('ScheduledPickupAt', sql.DateTimeOffset(0), asDate(checkin.pickupAt))
      .input('PickupAddress', sql.NVarChar(500), checkin.pickup.trim())
      .input('DropOffAirportCode', sql.Char(3), journey.origin.toUpperCase())
      .input('DropOffTerminal', sql.NVarChar(100), checkin.terminal || null)
      .input('TravellerCount', sql.SmallInt, caseItem.mode === 'cargo' ? null : asCount(checkin.travellers))
      .input('LuggageCount', sql.SmallInt, caseItem.mode === 'cargo' ? null : asCount(checkin.luggage));
    let transferId: number;
    if (existingTransferId) {
      transferRequest.input('AirportTransferId', sql.Int, existingTransferId);
      await transferRequest.query(`
        UPDATE AirportTransfers
        SET TransferType=:TransferType,TaskId=:TaskId,ScheduledPickupAt=:ScheduledPickupAt,PickupAddress=:PickupAddress,
            DropOffAirportCode=:DropOffAirportCode,DropOffTerminal=:DropOffTerminal,TravellerCount=:TravellerCount,LuggageCount=:LuggageCount
        WHERE AirportTransferId=:AirportTransferId AND FlightDayCheckInId=:FlightDayCheckInId;
      `);
      transferId = existingTransferId;
    } else {
      const transferResult = await transferRequest.query(`
        INSERT INTO AirportTransfers
          (FlightDayCheckInId,TransferType,TaskId,ScheduledPickupAt,PickupAddress,DropOffAirportCode,DropOffTerminal,TravellerCount,LuggageCount)
        VALUES
          (:FlightDayCheckInId,:TransferType,:TaskId,:ScheduledPickupAt,:PickupAddress,:DropOffAirportCode,:DropOffTerminal,:TravellerCount,:LuggageCount);
      `);
      transferId = transferResult.recordset[0]?.insertId as number;
    }
    const desired = checkin.transferPets.map((index) => {
      const petId = petIdAt(caseItem, index);
      return { petId, crate: checkin.crate[index] || null };
    });
    const existingPets = await new sql.Request(tx)
      .input('AirportTransferId', sql.Int, transferId)
      .query(`
        SELECT atp.AirportTransferPetId,jp.PetId
        FROM AirportTransferPets atp
        JOIN JourneyPets jp ON jp.JourneyPetId=atp.JourneyPetId
        WHERE atp.AirportTransferId=@AirportTransferId;
      `);
    for (const current of existingPets.recordset as Array<{ AirportTransferPetId: number; PetId: number }>) {
      if (!desired.some((item) => item.petId === current.PetId)) {
        await new sql.Request(tx)
          .input('AirportTransferPetId', sql.Int, current.AirportTransferPetId)
          .query('DELETE FROM AirportTransferPets WHERE AirportTransferPetId=@AirportTransferPetId');
      }
    }
    for (const item of desired) {
      const journeyPet = await new sql.Request(tx)
        .input('JourneyId', sql.Int, journey.id)
        .input('PetId', sql.Int, item.petId)
        .query('SELECT JourneyPetId FROM JourneyPets WHERE JourneyId=@JourneyId AND PetId=@PetId');
      const journeyPetId = journeyPet.recordset[0]?.JourneyPetId as number | undefined;
      if (!journeyPetId) throw new AppError(422, 'Transfer pets must be assigned to this journey.', 'PET_NOT_ON_JOURNEY');
      await new sql.Request(tx)
        .input('AirportTransferId', sql.Int, transferId)
        .input('JourneyPetId', sql.Int, journeyPetId)
        .input('TravelCrateSize', sql.NVarChar(100), item.crate)
        .query(`
          INSERT INTO AirportTransferPets (AirportTransferId,JourneyPetId,TravelCrateSize)
          VALUES (:AirportTransferId,:JourneyPetId,:TravelCrateSize)
          ON DUPLICATE KEY UPDATE TravelCrateSize=VALUES(TravelCrateSize);
        `);
    }
  }
}

async function saveReceivers(tx: MariaDbTransaction, postBookingId: number, userId: number, caseItem: z.infer<typeof caseSchema>) {
  for (const journey of caseItem.journeys) {
    const receiver = journey.receiver;
    if (!receiver) continue;
    if (!journey.id) throw new AppError(422, 'Save the journey before arranging its receiver.', 'JOURNEY_ID_REQUIRED');
    const agentPickup = receiver.choice === 'Agent pickup';
    if (agentPickup && !receiver.agent) {
      throw new AppError(422, 'Select a destination agent.', 'AGENT_REQUIRED');
    }
    const responseRecorded = agentPickup && Boolean(receiver.respondedAt);
    if (agentPickup && receiver.status !== 'Pending' && (!receiver.respondedAt || !receiver.responseFor)) {
      throw new AppError(422, 'Enter the agent response time and the arrival it covers.', 'AGENT_RESPONSE_DETAILS_REQUIRED');
    }
    await new sql.Request(tx)
      .input('JourneyId', sql.Int, journey.id)
      .input('PickupChoice', sql.VarChar(20), agentPickup ? 'AgentPickup' : 'ClientPickup')
      .input('ReceiverClientId', sql.Int, agentPickup ? null : caseItem.clientId)
      .input('AgentId', sql.Int, agentPickup ? Number(receiver.agent) : null)
      .input('AgentPickupStatus', sql.VarChar(20), agentPickup ? receiver.status : null)
      .input('PickupResponseForArrivalAt', sql.DateTimeOffset(0), agentPickup ? asDate(receiver.responseFor) : null)
      .input('AgentRespondedAt', sql.DateTimeOffset(0), agentPickup ? asDate(receiver.respondedAt) : null)
      .input('AgentResponseRecordedByUserId', sql.Int, responseRecorded ? userId : null)
      .input('DepartureContactStatus', sql.VarChar(20), agentPickup ? receiver.departureStatus : null)
      .input('AgentNotifiedOfDepartureAt', sql.DateTimeOffset(0), agentPickup ? asDate(receiver.notifiedAt) : null)
      .input('AvailabilityNotes', sql.NVarChar(500), receiver.availability || null)
      .query(`
        INSERT INTO JourneyReceivers
          (JourneyId,PickupChoice,ReceiverClientId,AgentId,AgentPickupStatus,PickupResponseForArrivalAt,
           AgentRespondedAt,AgentResponseRecordedByUserId,DepartureContactStatus,AgentNotifiedOfDepartureAt,AvailabilityNotes)
        VALUES
          (:JourneyId,:PickupChoice,:ReceiverClientId,:AgentId,:AgentPickupStatus,:PickupResponseForArrivalAt,
           :AgentRespondedAt,:AgentResponseRecordedByUserId,:DepartureContactStatus,:AgentNotifiedOfDepartureAt,:AvailabilityNotes)
        ON DUPLICATE KEY UPDATE
          PickupChoice=VALUES(PickupChoice),ReceiverClientId=VALUES(ReceiverClientId),AgentId=VALUES(AgentId),
          AgentPickupStatus=VALUES(AgentPickupStatus),PickupResponseForArrivalAt=VALUES(PickupResponseForArrivalAt),
          AgentRespondedAt=VALUES(AgentRespondedAt),AgentResponseRecordedByUserId=VALUES(AgentResponseRecordedByUserId),
          DepartureContactStatus=VALUES(DepartureContactStatus),AgentNotifiedOfDepartureAt=VALUES(AgentNotifiedOfDepartureAt),
          AvailabilityNotes=VALUES(AvailabilityNotes);
      `);
  }
}

async function saveTasks(tx: MariaDbTransaction, postBookingId: number, caseItem: z.infer<typeof caseSchema>) {
  for (const task of caseItem.tasks) {
    const flightLegId = task.flightLegId === '' ? null : task.flightLegId;
    if (flightLegId !== null) {
      const leg = await new sql.Request(tx)
        .input('FlightLegId', sql.Int, flightLegId)
        .input('PostBookingId', sql.Int, postBookingId)
        .query(`
          SELECT l.FlightLegId FROM FlightLegs l
          JOIN ExportJourneys j ON j.JourneyId=l.JourneyId
          WHERE l.FlightLegId=@FlightLegId AND j.PostBookingId=@PostBookingId
        `);
      if (!leg.recordset.length) {
        throw new AppError(422, 'The selected follow-up flight leg does not belong to this case.', 'INVALID_TASK_FLIGHT_LEG');
      }
    }
    const assignedToUserId = task.assignee ? Number(task.assignee) : null;
    const taskStatus = task.status === 'In progress' ? 'InProgress' : task.status;
    if (taskStatus !== 'Queued' && !assignedToUserId) {
      throw new AppError(422, 'Assign a staff member before starting or completing a task.', 'TASK_ASSIGNEE_REQUIRED');
    }
    if (taskStatus === 'Completed' && !task.completed) {
      throw new AppError(422, 'Enter the actual completion time for a completed task.', 'TASK_COMPLETION_REQUIRED');
    }
    const assignedAt = assignedToUserId ? asDate(task.assignedAt) ?? new Date() : null;
    const taskRequest = new sql.Request(tx)
      .input('PostBookingId', sql.Int, postBookingId)
      .input('FlightLegId', sql.Int, flightLegId)
      .input('TaskType', sql.NVarChar(60), task.type.trim())
      .input('AssignedTeam', sql.VarChar(30), TEAM_CODES[task.team])
      .input('AssignedToUserId', sql.Int, assignedToUserId)
      .input('AssignedAt', sql.DateTimeOffset(0), assignedAt)
      .input('StartedAt', sql.DateTimeOffset(0), asDate(task.started))
      .input('CompletedAt', sql.DateTimeOffset(0), asDate(task.completed))
      .input('TaskStatus', sql.VarChar(20), taskStatus);
    if (task.id) {
      taskRequest.input('TaskId', sql.Int, task.id);
      await taskRequest.query(`
        UPDATE PostBookingTasks
        SET TaskType=:TaskType,FlightLegId=:FlightLegId,AssignedTeam=:AssignedTeam,AssignedToUserId=:AssignedToUserId,
            AssignedAt=:AssignedAt,StartedAt=:StartedAt,CompletedAt=:CompletedAt,TaskStatus=:TaskStatus
        WHERE TaskId=:TaskId AND PostBookingId=:PostBookingId;
      `);
    } else {
      await taskRequest.query(`
        INSERT INTO PostBookingTasks
          (PostBookingId,TaskType,FlightLegId,AssignedTeam,AssignedToUserId,AssignedAt,StartedAt,CompletedAt,TaskStatus)
        VALUES
          (:PostBookingId,:TaskType,:FlightLegId,:AssignedTeam,:AssignedToUserId,:AssignedAt,:StartedAt,:CompletedAt,:TaskStatus);
      `);
    }
  }
}

export const postbookingRouter = Router();
postbookingRouter.use(requireAuth);

async function ensureCaseIsActive(db: DbPool, postBookingId: number) {
  const result = await db.execute(
    'SELECT CaseStatus FROM PostBookings WHERE PostBookingId=:postBookingId LIMIT 1',
    { postBookingId },
  );
  const row = (result[0] as Array<{ CaseStatus: string }>)[0];
  if (!row) throw new AppError(404, 'Post-Booking case not found.', 'POSTBOOKING_NOT_FOUND');
  if (row.CaseStatus !== 'Active') {
    throw new AppError(409, 'Completed or cancelled cases cannot be changed.', 'CASE_TERMINAL');
  }
}

postbookingRouter.get('/catalogs', async (_req, res, next) => {
  try {
    const result = await withConnection(async (db) => db.query(`
      SELECT UserId,FullName,Department,Role FROM Users ORDER BY FullName;
      SELECT AgentId,AgentName,CompanyName,PhoneNumber,Email FROM DestinationAgents ORDER BY AgentName;
      SELECT DestinationHolidayId,CountryCode,RegionOrCity,LocalDate,HolidayName
      FROM DestinationHolidays ORDER BY CountryCode,LocalDate,HolidayName;
    `));
    const recordsets = result[0] as unknown as Array<Array<Record<string, unknown>>>;
    if (recordsets.length !== 3) throw new Error('Post-Booking catalogs returned an incomplete response.');
    sendSuccess(res, { staff: recordsets[0], agents: recordsets[1], holidays: recordsets[2] });
  } catch (error) {
    next(error);
  }
});

postbookingRouter.get('/flights', async (req, res, next) => {
  try {
    const input = flightLookupSchema.parse(req.query);
    const reference = input.reference.replace(/[\s-]+/g, '').toUpperCase();
    if (!reference) {
      throw new AppError(422, 'Enter a flight number, passenger ticket number, or AWB.', 'FLIGHT_REFERENCE_REQUIRED');
    }

    const result = await withConnection((db) => db.execute(`
      /* POSTBOOKING_FLIGHT_LOOKUP */
      SELECT j.JourneyId,j.DestinationCountryCode,j.DestinationCity,j.DestinationTimeZone,
             j.OriginAirportCode,j.FinalDestinationAirportCode,j.AirWaybillNumber,j.PassengerTicketNumber,
             l.FlightLegId,l.LegNumber,l.CarrierName,l.FlightNumber,
             l.DepartureAirportCode,l.ArrivalAirportCode,l.ScheduledDepartureAt,l.ScheduledArrivalAt,
             (SELECT MAX(lastLeg.LegNumber) FROM FlightLegs lastLeg
              WHERE lastLeg.JourneyId=j.JourneyId) AS LastLegNumber
      FROM ExportJourneys j
      JOIN FlightLegs l ON l.JourneyId=j.JourneyId
      WHERE j.JourneyId IN (
        SELECT candidate.JourneyId
        FROM ExportJourneys candidate
        WHERE EXISTS (
          SELECT 1
          FROM FlightLegs matchedLeg
          WHERE matchedLeg.JourneyId=candidate.JourneyId
            AND (
              (:mode='cargo'
                AND UPPER(REPLACE(REPLACE(COALESCE(candidate.AirWaybillNumber,''),' ',''),'-',''))=:reference)
              OR (:mode<>'cargo' AND (
                UPPER(REPLACE(REPLACE(COALESCE(matchedLeg.FlightNumber,''),' ',''),'-',''))=:reference
                OR UPPER(REPLACE(REPLACE(COALESCE(candidate.PassengerTicketNumber,''),' ',''),'-',''))=:reference
              ))
            )
        )
          AND (:origin='' OR candidate.OriginAirportCode=:origin)
          AND (:destination='' OR candidate.FinalDestinationAirportCode=:destination)
          AND (:departureDate='' OR EXISTS (
            SELECT 1 FROM FlightLegs firstLeg
            WHERE firstLeg.JourneyId=candidate.JourneyId
              AND firstLeg.LegNumber=(
                SELECT MIN(firstNumber.LegNumber)
                FROM FlightLegs firstNumber
                WHERE firstNumber.JourneyId=candidate.JourneyId
              )
              AND DATE(DATE_ADD(firstLeg.ScheduledDepartureAt, INTERVAL 4 HOUR))=:departureDate
          ))
        ORDER BY candidate.JourneyId DESC
        LIMIT 10
      )
      ORDER BY j.JourneyId,l.LegNumber;
    `, {
      mode: input.mode,
      reference,
      origin: input.origin.toUpperCase(),
      destination: input.destination.toUpperCase(),
      departureDate: input.departureDate,
    }));

    const rows = result[0] as Array<Record<string, unknown>>;
    const journeys = new Map<number, Record<string, unknown> & { legs: Array<Record<string, unknown>> }>();
    for (const row of rows) {
      const journeyId = Number(row.JourneyId);
      let journey = journeys.get(journeyId);
      if (!journey) {
        journey = {
          journeyId,
          countryCode: row.DestinationCountryCode,
          city: row.DestinationCity,
          timeZone: row.DestinationTimeZone,
          originAirportCode: row.OriginAirportCode,
          finalDestinationAirportCode: row.FinalDestinationAirportCode,
          airWaybillNumber: row.AirWaybillNumber,
          passengerTicketNumber: row.PassengerTicketNumber,
          legs: [],
        };
        journeys.set(journeyId, journey);
      }
      journey.legs.push({
        flightLegId: row.FlightLegId,
        legNumber: row.LegNumber,
        carrierName: row.CarrierName,
        flightNumber: row.FlightNumber,
        departureAirportCode: row.DepartureAirportCode,
        arrivalAirportCode: row.ArrivalAirportCode,
        scheduledDepartureAt: row.ScheduledDepartureAt,
        scheduledArrivalAt: row.ScheduledArrivalAt,
        departureTimeZone: Number(row.LegNumber) === 1 ? 'Asia/Dubai' : null,
        arrivalTimeZone: Number(row.LegNumber) === Number(row.LastLegNumber) ? row.DestinationTimeZone : null,
      });
    }

    sendSuccess(res, { items: [...journeys.values()] });
  } catch (error) {
    next(error);
  }
});

postbookingRouter.get('/', async (_req, res, next) => {
  try {
    const result = await withConnection(async (db) => db.query(`
      SELECT pb.PostBookingId,pb.PreBookingId,fn_CaseReference(pb.PostBookingId) AS CaseRef,
             pb.WorkflowStatus,pb.CaseStatus,pb.CancellationDate,pb.CancellationReason,
             pb.CancelledBy,pb.CancelledByUserId,cancelled.FullName AS CancelledByName,
             pb.ApprovedAt,approved.FullName AS ApprovedBy,
             pb.DownPaymentConfirmedAt,paid.FullName AS PaidBy,pb.CreatedAt,
             p.MovementDirection,p.TravelMode,p.TravelPreferences,
             c.ClientId,c.ClientName,c.ClientEmail,c.ClientPhoneNumber,c.ClientAddress
      FROM PostBookings pb
      JOIN PreBookings p ON p.PreBookingId=pb.PreBookingId
      JOIN Clients c ON c.ClientId=p.ClientId
      LEFT JOIN Users approved ON approved.UserId=pb.ApprovedByUserId
      LEFT JOIN Users paid ON paid.UserId=pb.DownPaymentConfirmedByUserId
      LEFT JOIN Users cancelled ON cancelled.UserId=pb.CancelledByUserId
      ORDER BY pb.CreatedAt DESC,pb.PostBookingId DESC;

      SELECT p.PetId,p.PreBookingId,p.PetName,p.PetType,b.BreedName,v.VaccineName,pv.Status
      FROM Pets p
      JOIN PreBookings pre ON pre.PreBookingId=p.PreBookingId
      JOIN PostBookings pb ON pb.PreBookingId=pre.PreBookingId
      LEFT JOIN Breeds b ON b.BreedId=p.BreedId
      LEFT JOIN PetVaccinations pv ON pv.PetId=p.PetId
      LEFT JOIN Vaccines v ON v.VaccineId=pv.VaccineId
      ORDER BY pb.PostBookingId,p.PetId,v.VaccineName;

      SELECT j.JourneyId,j.PostBookingId,j.PlannedTravelMonth,j.PlannedTravelYear,j.OriginAirportCode,
             j.FinalDestinationAirportCode,j.DestinationCountryCode,j.DestinationCity,j.DestinationTimeZone,
             j.PassengerTicketNumber,j.AirWaybillNumber,j.CargoFlightType,j.LandVehicleType
      FROM ExportJourneys j ORDER BY j.PostBookingId,j.JourneyId;

      SELECT jp.JourneyId,jp.PetId FROM JourneyPets jp ORDER BY jp.JourneyId,jp.PetId;

      SELECT l.FlightLegId,l.JourneyId,l.LegNumber,l.CarrierName,l.FlightNumber,
             l.DepartureAirportCode,l.ArrivalAirportCode,l.ScheduledDepartureAt,l.ScheduledArrivalAt,
             l.PreviousScheduledDepartureAt,l.PreviousScheduledArrivalAt,l.DisruptionReason,
             (SELECT e.FlightStatus FROM FlightLegStatusEvents e
              WHERE e.FlightLegId=l.FlightLegId
              ORDER BY e.StatusAt DESC,e.FlightLegStatusEventId DESC LIMIT 1) AS FlightStatus
      FROM FlightLegs l ORDER BY l.JourneyId,l.LegNumber;

      SELECT d.JourneyId,d.DepartureLocation,d.ArrivalLocation,d.ScheduledDepartureAt,d.ScheduledArrivalAt
      FROM LandTransportDetails d;

      SELECT v.MoccaeVisitId,v.PostBookingId,v.TaskId,v.VisitArrangement,v.ClientConfirmationStatus,
             v.ScheduledAt,v.PickupAddress,v.ReturnAddress,v.ActualPetPickupAt,v.ActualPetReturnedAt,
             v.ClientArrivedAt,v.ClientExitedAt
      FROM MoccaeVisits v ORDER BY v.PostBookingId,v.MoccaeVisitId;

      SELECT vp.MoccaeVisitId,vp.PetId,vp.InspectionCompletedAt,vp.ApprovalStatus,vp.DecisionAt,vp.Notes
      FROM MoccaeVisitPets vp ORDER BY vp.MoccaeVisitId,vp.PetId;

      SELECT f.FlightDayCheckInId,f.JourneyId,f.ClientConfirmationStatus,f.ClientConfirmedAt,
             f.AirportAssistanceRequired,f.TaxiRequired,f.CargoCheckInChoice
      FROM FlightDayCheckIns f ORDER BY f.JourneyId;

      SELECT t.AirportTransferId,t.FlightDayCheckInId,t.TransferType,t.TaskId,t.ScheduledPickupAt,
             t.PickupAddress,t.DropOffAirportCode,t.DropOffTerminal,t.TravellerCount,t.LuggageCount
      FROM AirportTransfers t ORDER BY t.FlightDayCheckInId,t.AirportTransferId;

      SELECT atp.AirportTransferId,jp.PetId,atp.TravelCrateSize
      FROM AirportTransferPets atp
      JOIN JourneyPets jp ON jp.JourneyPetId=atp.JourneyPetId
      ORDER BY atp.AirportTransferId,jp.PetId;

      SELECT r.JourneyId,r.PickupChoice,r.ReceiverClientId,r.AgentId,a.AgentName,a.PhoneNumber,a.Email,
             r.AgentPickupStatus,r.PickupResponseForArrivalAt,r.AgentRespondedAt,
             r.DepartureContactStatus,r.AgentNotifiedOfDepartureAt,r.AvailabilityNotes
      FROM JourneyReceivers r
      LEFT JOIN DestinationAgents a ON a.AgentId=r.AgentId;

      SELECT t.TaskId,t.PostBookingId,t.TaskType,t.FlightLegId,l.LegNumber AS FlightLegNumber,
             l.FlightNumber AS LinkedFlightNumber,t.AssignedTeam,t.AssignedToUserId,u.FullName AS AssigneeName,
             t.AssignedAt,t.StartedAt,t.CompletedAt,t.TaskStatus
      FROM PostBookingTasks t
      LEFT JOIN Users u ON u.UserId=t.AssignedToUserId
      LEFT JOIN FlightLegs l ON l.FlightLegId=t.FlightLegId
      ORDER BY t.PostBookingId,t.TaskId;
    `));
    const recordsets = result[0] as unknown as Array<Array<Record<string, unknown>>>;
    if (recordsets.length !== 13) throw new Error('Post-Booking API returned an incomplete response.');
    sendSuccess(res, {
      items: recordsets[0],
      pets: recordsets[1],
      journeys: recordsets[2],
      journeyPets: recordsets[3],
      legs: recordsets[4],
      landDetails: recordsets[5],
      visits: recordsets[6],
      visitPets: recordsets[7],
      checkins: recordsets[8],
      transfers: recordsets[9],
      transferPets: recordsets[10],
      receivers: recordsets[11],
      tasks: recordsets[12],
    });
  } catch (error) {
    next(error);
  }
});

postbookingRouter.post('/:postBookingId/approve', async (req, res, next) => {
  try {
    const postBookingId = idSchema.parse(req.params.postBookingId);
    await withConnection(async (db) => {
      await ensureCaseIsActive(db, postBookingId);
      await new sql.Request(db)
        .input('PostBookingId', sql.Int, postBookingId)
        .input('ApprovedByUserId', sql.Int, req.authUser!.userId)
        .execute('usp_ApproveIntake');
    });
    sendSuccess(res, { postBookingId }, 200, 'Intake approved');
  } catch (error) {
    next(error);
  }
});

postbookingRouter.post('/:postBookingId/confirm-down-payment', requireRole('Accounts'), async (req, res, next) => {
  try {
    const postBookingId = idSchema.parse(req.params.postBookingId);
    await withConnection(async (db) => {
      await ensureCaseIsActive(db, postBookingId);
      await new sql.Request(db)
        .input('PostBookingId', sql.Int, postBookingId)
        .input('ConfirmedByUserId', sql.Int, req.authUser!.userId)
        .execute('usp_ConfirmDownPayment');
    });
    sendSuccess(res, { postBookingId }, 200, 'Down payment confirmed');
  } catch (error) {
    next(error);
  }
});

postbookingRouter.post('/:postBookingId/cancel', async (req, res, next) => {
  try {
    const postBookingId = idSchema.parse(req.params.postBookingId);
    const input = cancellationSchema.parse(req.body);
    const result = await withConnection(async (db) => db.execute(
      `UPDATE PostBookings
       SET CaseStatus='Cancelled',
           CancellationDate=UTC_TIMESTAMP(0),
           CancellationReason=:reason,
           CancelledBy=:cancelledBy,
           CancelledByUserId=:userId
       WHERE PostBookingId=:postBookingId AND CaseStatus='Active'`,
      {
        postBookingId,
        reason: input.reason,
        cancelledBy: input.cancelledBy,
        userId: req.authUser!.userId,
      },
    ));
    if (Number((result[0] as { affectedRows: number }).affectedRows) !== 1) {
      const current = await withConnection((db) => db.execute(
        'SELECT PostBookingId FROM PostBookings WHERE PostBookingId=:postBookingId LIMIT 1',
        { postBookingId },
      ));
      if (!(current[0] as unknown[]).length) {
        throw new AppError(404, 'Post-Booking case not found.', 'POSTBOOKING_NOT_FOUND');
      }
      throw new AppError(409, 'Only active cases can be cancelled.', 'CASE_TERMINAL');
    }
    sendSuccess(res, { postBookingId, caseStatus: 'Cancelled' }, 200, 'Case cancelled');
  } catch (error) {
    next(error);
  }
});

postbookingRouter.post('/:postBookingId/complete', async (req, res, next) => {
  try {
    const postBookingId = idSchema.parse(req.params.postBookingId);
    const result = await withConnection(async (db) => db.execute(
      `UPDATE PostBookings SET CaseStatus='Completed'
       WHERE PostBookingId=:postBookingId AND CaseStatus='Active'`,
      { postBookingId },
    ));
    if (Number((result[0] as { affectedRows: number }).affectedRows) !== 1) {
      const current = await withConnection((db) => db.execute(
        'SELECT PostBookingId FROM PostBookings WHERE PostBookingId=:postBookingId LIMIT 1',
        { postBookingId },
      ));
      if (!(current[0] as unknown[]).length) {
        throw new AppError(404, 'Post-Booking case not found.', 'POSTBOOKING_NOT_FOUND');
      }
      throw new AppError(409, 'Only active cases can be completed.', 'CASE_TERMINAL');
    }
    sendSuccess(res, { postBookingId, caseStatus: 'Completed' }, 200, 'Case completed');
  } catch (error) {
    next(error);
  }
});

postbookingRouter.put('/:postBookingId/modules/:module', async (req, res, next) => {
  try {
    const postBookingId = idSchema.parse(req.params.postBookingId);
    const module = moduleSchema.parse(req.params.module);
    const { caseItem } = moduleBodySchema.parse(req.body);
    if (caseItem.postBookingId !== postBookingId) {
      throw new AppError(422, 'The case ID does not match the request.', 'CASE_ID_MISMATCH');
    }
    await withConnection(async (db) => inTransaction(db, async (tx) => {
      await ensureActiveCase(tx, postBookingId);
      if (module === 'journey') await saveJourneys(tx, postBookingId, req.authUser!.userId, caseItem);
      if (module === 'moccae') await saveVisits(tx, postBookingId, caseItem);
      if (module === 'checkin') await saveCheckins(tx, caseItem);
      if (module === 'receiver') await saveReceivers(tx, postBookingId, req.authUser!.userId, caseItem);
      if (module === 'tasks') await saveTasks(tx, postBookingId, caseItem);
    }));
    sendSuccess(res, { postBookingId, module }, 200, 'Post-Booking module saved');
  } catch (error) {
    next(error);
  }
});
