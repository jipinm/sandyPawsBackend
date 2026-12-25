export interface WorkflowReadiness {
  land: boolean;
  fullyPaid: boolean;
  documentsComplete: boolean;
  appointmentConfirmed: boolean;
  flightsBooked: boolean;
}

export interface WorkflowBlocker {
  code: string;
  message: string;
}

export function workflowBlocker(readiness: WorkflowReadiness): WorkflowBlocker | null {
  if (!readiness.fullyPaid) {
    return { code: 'BALANCE_DUE', message: 'Complete the outstanding payment before continuing.' };
  }
  if (!readiness.documentsComplete) {
    return { code: 'DOCUMENTS_PENDING', message: 'Complete Documents Collection before continuing.' };
  }
  if (!readiness.appointmentConfirmed) {
    return { code: 'MOCCAE_CONFIRMATION_REQUIRED', message: 'Confirm the MOCCAE appointment before continuing.' };
  }
  if (!readiness.land && !readiness.flightsBooked) {
    return { code: 'FLIGHT_BOOKING_REQUIRED', message: 'Book every air journey before continuing.' };
  }
  return null;
}

export function visitHasExecution(visit: {
  pickedUp?: string;
  returned?: string;
  arrived?: string;
  exited?: string;
  pets?: Record<string, unknown>;
}): boolean {
  return Boolean(visit.pickedUp || visit.returned || visit.arrived || visit.exited
    || Object.keys(visit.pets ?? {}).length);
}
