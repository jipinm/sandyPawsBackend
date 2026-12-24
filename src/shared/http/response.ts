import type { Response } from 'express';

const responseCodes: Record<number, string> = {
  400: '101',
  401: '102',
  403: '103',
  404: '104',
  409: '105',
  422: '106',
  429: '107',
  426: '108',
  413: '109',
};

export const sendSuccess = (
  res: Response,
  responseData: Record<string, unknown>,
  statusCode = 200,
  responseMessage = 'Request completed successfully',
) => res.status(statusCode).json({
  status: 'success',
  responseCode: '000',
  responseMessage,
  responseData,
});

export const sendFailure = (
  res: Response,
  statusCode: number,
  responseMessage: string,
  responseCode = responseCodes[statusCode] ?? '199',
) => res.status(statusCode).json({
  status: 'failed',
  responseCode,
  responseMessage,
  responseData: '',
});
