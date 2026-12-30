import { describe, expect, it } from 'vitest';
import { databaseConstraintFailure } from './errorHandler.js';

describe('database constraint errors', () => {
  it('turns MariaDB CHECK violations into actionable validation responses', () => {
    expect(databaseConstraintFailure({ code: 'ER_CHECK_CONSTRAINT_VIOLATED', errno: 4025 })).toEqual({
      status: 422,
      message: 'The submitted values violate a database rule. Check the selected status and numeric values.',
    });
  });

  it('reports unique and foreign-key conflicts without exposing SQL details', () => {
    expect(databaseConstraintFailure({ code: 'ER_DUP_ENTRY', errno: 1062 })).toMatchObject({
      status: 409,
    });
    expect(databaseConstraintFailure({ code: 'ER_NO_REFERENCED_ROW_2', errno: 1452 })).toMatchObject({
      status: 422,
    });
    expect(databaseConstraintFailure({ code: 'ER_ROW_IS_REFERENCED_2', errno: 1451 })).toMatchObject({
      status: 409,
    });
    expect(databaseConstraintFailure({ code: 'ER_BAD_FIELD_ERROR', errno: 1054 })).toBeNull();
  });
});

describe('trigger business rules', () => {
  it('returns the trigger message as a conflict instead of a 500', () => {
    expect(databaseConstraintFailure({ errno: 50003, sqlState: '45000', sqlMessage: 'Journey fields do not match the travel mode.' }))
      .toEqual({ status: 409, message: 'Journey fields do not match the travel mode.' });
    expect(databaseConstraintFailure({ errno: 50003, sqlState: 'HY000' })).toBeNull();
  });
});
