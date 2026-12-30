/** Pure Post-Booking rules that do not need a database connection. */

export interface StaffRow {
  UserId: number;
  Department: string | null;
  IsActive: number | boolean;
}

/**
 * Users who may be selected as PRO: active Ground Logistics staff. Until such users exist,
 * every active user is eligible so that the pickup flows can still be completed.
 * The frontend applies the same rule in `proStaff`.
 */
export function eligibleProIds(users: StaffRow[]): Set<number> {
  const active = users.filter((user) => Number(user.IsActive) === 1);
  const logistics = active.filter((user) => /ground\s*logistics/i.test(user.Department ?? ''));
  return new Set((logistics.length ? logistics : active).map((user) => Number(user.UserId)));
}

interface RouteInput {
  booked: boolean;
  origin: string;
  awb: string;
  legs: Array<{ from: string }>;
}

export function journeyRuleViolation(mode: string, journey: RouteInput): { code: string; message: string } | null {
  if (mode === 'jet' && [journey.origin, journey.legs[0]?.from ?? ''].some((code) => code.toUpperCase() === 'SHJ')) {
    return { code: 'JET_ORIGIN_UNSUPPORTED', message: 'Private jet journeys cannot depart from SHJ.' };
  }
  if (mode === 'cargo' && journey.booked && !journey.awb.trim()) {
    return { code: 'AWB_REQUIRED', message: 'Enter the air waybill number (AWB) for a booked cargo journey.' };
  }
  return null;
}

/** True when a saved arrival time or destination time zone differs from the incoming one. */
export function arrivalChanged(
  stored: { arrival: Date | string | null; zone: string | null },
  incoming: { arrival: Date | null; zone: string | null },
): boolean {
  const seconds = (value: Date | string | null) => (value ? Math.floor(new Date(value).getTime() / 1000) : null);
  return seconds(stored.arrival) !== seconds(incoming.arrival) || (stored.zone || '') !== (incoming.zone || '');
}
