import type { NextFunction, Request, Response } from 'express';
import { describe, expect, it } from 'vitest';
import { requireRole } from './auth.js';

function runRoleCheck(userRole: string, allowedRoles: string[]) {
  let nextError: unknown;
  const middleware = requireRole(...allowedRoles);
  middleware(
    { authUser: { userId: 1, email: 'user@example.test', role: userRole, name: 'Test User' } } as Request,
    {} as Response,
    ((error?: unknown) => { nextError = error; }) as NextFunction,
  );
  return nextError;
}

describe('requireRole', () => {
  it('grants admin access to role-protected actions', () => {
    expect(runRoleCheck('admin', ['Accounts'])).toBeUndefined();
    expect(runRoleCheck('Admin', ['Operations'])).toBeUndefined();
  });

  it('keeps existing role-specific access and rejects other roles', () => {
    expect(runRoleCheck('Accounts', ['accounts'])).toBeUndefined();
    expect(runRoleCheck('Operations', ['Accounts'])).toMatchObject({
      status: 403,
      code: 'FORBIDDEN',
    });
  });
});
