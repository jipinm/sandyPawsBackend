import { describe, expect, it } from 'vitest';
import { arrivalChanged, eligibleProIds, journeyRuleViolation } from './postBookingRules.js';

const journey = { booked: true, origin: 'DXB', awb: '000-1', legs: [{ from: 'DXB' }] };

describe('journeyRuleViolation', () => {
  it('requires an AWB only for booked cargo', () => {
    expect(journeyRuleViolation('cargo', { ...journey, awb: '  ' })?.code).toBe('AWB_REQUIRED');
    expect(journeyRuleViolation('cargo', journey)).toBeNull();
    expect(journeyRuleViolation('cargo', { ...journey, booked: false, awb: '', legs: [] })).toBeNull();
    expect(journeyRuleViolation('cabin', { ...journey, awb: '' })).toBeNull();
  });

  it('rejects SHJ for private jet only', () => {
    expect(journeyRuleViolation('jet', { ...journey, origin: 'shj', legs: [] })?.code).toBe('JET_ORIGIN_UNSUPPORTED');
    expect(journeyRuleViolation('jet', { ...journey, legs: [{ from: 'SHJ' }] })?.code).toBe('JET_ORIGIN_UNSUPPORTED');
    expect(journeyRuleViolation('cabin', { ...journey, origin: 'SHJ' })).toBeNull();
  });
});

describe('arrivalChanged', () => {
  const stored = { arrival: '2027-01-01T13:30:00Z', zone: 'Europe/London' };

  it('ignores an unchanged arrival', () => {
    expect(arrivalChanged(stored, { arrival: new Date('2027-01-01T13:30:00Z'), zone: 'Europe/London' })).toBe(false);
  });

  it('detects a new time or time zone', () => {
    expect(arrivalChanged(stored, { arrival: new Date('2027-01-01T14:00:00Z'), zone: 'Europe/London' })).toBe(true);
    expect(arrivalChanged(stored, { arrival: new Date('2027-01-01T13:30:00Z'), zone: 'Europe/Paris' })).toBe(true);
    expect(arrivalChanged(stored, { arrival: null, zone: 'Europe/London' })).toBe(true);
  });
});

describe('eligibleProIds', () => {
  const users = [
    { UserId: 1, Department: 'QA', IsActive: 1 },
    { UserId: 2, Department: 'Ground Logistics', IsActive: 1 },
    { UserId: 3, Department: 'GroundLogistics', IsActive: 0 },
  ];

  it('limits the list to active Ground Logistics staff', () => {
    expect([...eligibleProIds(users)]).toEqual([2]);
  });

  it('falls back to active users when no Ground Logistics staff exist', () => {
    expect([...eligibleProIds([users[0], users[2]])]).toEqual([1]);
  });
});
