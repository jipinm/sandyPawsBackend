import { describe, expect, it } from 'vitest';
import { visitHasExecution, workflowBlocker, type WorkflowReadiness } from './workflowReadiness.js';

const ready: WorkflowReadiness = {
  land: false,
  fullyPaid: true,
  documentsComplete: true,
  appointmentConfirmed: true,
  flightsBooked: true,
};

describe('Post-Booking downstream prerequisites', () => {
  it.each([
    [{ ...ready, fullyPaid: false }, 'BALANCE_DUE'],
    [{ ...ready, documentsComplete: false }, 'DOCUMENTS_PENDING'],
    [{ ...ready, appointmentConfirmed: false }, 'MOCCAE_CONFIRMATION_REQUIRED'],
    [{ ...ready, flightsBooked: false }, 'FLIGHT_BOOKING_REQUIRED'],
  ] as const)('reports the active blocker %#', (readiness, code) => {
    expect(workflowBlocker(readiness)?.code).toBe(code);
  });

  it('lets land journeys bypass flight booking but still requires all other prerequisites', () => {
    expect(workflowBlocker({ ...ready, land: true, flightsBooked: false })).toBeNull();
    expect(workflowBlocker({ ...ready, land: true, flightsBooked: false, fullyPaid: false })?.code)
      .toBe('BALANCE_DUE');
  });

  it('treats attendance and per-pet inspection records as execution', () => {
    expect(visitHasExecution({ arrived: '2026-12-25T10:00:00Z' })).toBe(true);
    expect(visitHasExecution({ pets: { '0': { approval: 'Pending' } } })).toBe(true);
    expect(visitHasExecution({})).toBe(false);
  });
});
