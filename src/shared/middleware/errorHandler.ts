import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { AppError } from '../errors/AppError.js';
import { sendFailure } from '../http/response.js';

export function databaseConstraintFailure(error: unknown) {
  if (!error || typeof error !== 'object') return null;

  const code = 'code' in error && typeof error.code === 'string' ? error.code : '';
  const errno = 'errno' in error && typeof error.errno === 'number' ? error.errno : 0;
  if (code === 'ER_CHECK_CONSTRAINT_VIOLATED' || errno === 4025) {
    return {
      status: 422,
      message: 'The submitted values violate a database rule. Check the selected status and numeric values.',
    };
  }
  if (code === 'ER_DUP_ENTRY' || errno === 1062) {
    return {
      status: 409,
      message: 'A record with these values already exists.',
    };
  }
  if (code === 'ER_NO_REFERENCED_ROW_2' || errno === 1452) {
    return {
      status: 422,
      message: 'A referenced record could not be found. Refresh the available records and try again.',
    };
  }
  if (code === 'ER_ROW_IS_REFERENCED_2' || errno === 1451) {
    return {
      status: 409,
      message: 'This record is still referenced by another record and cannot be changed.',
    };
  }
  // Business rules raised by our own triggers (database/mysql/05 and 08) carry a readable message.
  const sqlState = 'sqlState' in error ? error.sqlState : '';
  if (sqlState === '45000' && ((errno >= 50001 && errno <= 50018) || errno === 50110 || errno === 50111)) {
    return {
      status: 409,
      message: 'sqlMessage' in error && typeof error.sqlMessage === 'string'
        ? error.sqlMessage
        : 'The change violates a database business rule.',
    };
  }
  return null;
}

function safeErrorDetails(error: unknown) {
  if (!error || typeof error !== 'object') return { name: 'UnknownError' };

  return {
    name: error instanceof Error ? error.name : 'UnknownError',
    ...('code' in error && typeof error.code === 'string' ? { code: error.code } : {}),
    ...('errno' in error && typeof error.errno === 'number' ? { errno: error.errno } : {}),
    ...('sqlState' in error && typeof error.sqlState === 'string' ? { sqlState: error.sqlState } : {}),
  };
}

export const errorHandler = (error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof SyntaxError && 'status' in error && error.status === 400 && 'body' in error) {
    return sendFailure(res, 400, 'Malformed JSON request body');
  }
  if (error instanceof Error && 'status' in error && error.status === 413) {
    return sendFailure(res, 413, 'Request body exceeds the 1 MiB limit');
  }
  if (error instanceof ZodError) {
    return sendFailure(res, 422, 'Validation failed');
  }
  if (error instanceof AppError) {
    if (error.code === 'INVALID_CREDENTIALS') {
      return sendFailure(res, error.status, error.message, '101');
    }
    return sendFailure(res, error.status, error.message);
  }
  const constraintFailure = databaseConstraintFailure(error);
  if (constraintFailure) {
    return sendFailure(res, constraintFailure.status, constraintFailure.message);
  }
  // Method and path (no query string or body) show which request failed.
  console.error('Unhandled API error', {
    request: `${_req?.method} ${_req?.originalUrl?.split('?')[0]}`,
    ...(error instanceof AggregateError
      ? { error: safeErrorDetails(error), causes: error.errors.map(safeErrorDetails) }
      : safeErrorDetails(error)),
  });
  return sendFailure(res, 500, 'Unexpected server error');
};
