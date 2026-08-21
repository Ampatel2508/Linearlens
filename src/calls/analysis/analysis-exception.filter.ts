import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpStatus,
} from '@nestjs/common';
import { Response } from 'express';

import {
  AcousticServiceUnavailableError,
  CallAnalyzerError,
  GeminiAuthError,
  GeminiRateLimitError,
  GeminiUnavailableError,
  SarvamAuthError,
  SarvamRateLimitError,
  SarvamTimeoutError,
  SarvamTranscriptionError,
  ValidationError,
} from './errors';

/** Maps CallAnalyzerError subclasses to HTTP status codes, ported from routes.py `_status_for`. */
function statusFor(exc: CallAnalyzerError): number {
  if (exc instanceof ValidationError) {
    return HttpStatus.BAD_REQUEST;
  }
  if (exc instanceof SarvamAuthError || exc instanceof GeminiAuthError) {
    return HttpStatus.UNAUTHORIZED;
  }
  if (
    exc instanceof SarvamRateLimitError ||
    exc instanceof GeminiRateLimitError
  ) {
    return HttpStatus.TOO_MANY_REQUESTS;
  }
  if (
    exc instanceof SarvamTimeoutError ||
    exc instanceof GeminiUnavailableError ||
    exc instanceof AcousticServiceUnavailableError
  ) {
    return HttpStatus.SERVICE_UNAVAILABLE;
  }
  if (
    exc instanceof SarvamTranscriptionError &&
    exc.detail &&
    (exc.detail.includes('model_overloaded') || exc.detail.includes('503'))
  ) {
    return HttpStatus.SERVICE_UNAVAILABLE;
  }
  return HttpStatus.INTERNAL_SERVER_ERROR;
}

function errorBody(exc: CallAnalyzerError) {
  return {
    error: {
      error_code: exc.errorCode,
      message: exc.message,
      detail: exc.detail,
    },
  };
}

@Catch(CallAnalyzerError)
export class AnalysisExceptionFilter implements ExceptionFilter {
  catch(exception: CallAnalyzerError, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    response.status(statusFor(exception)).json(errorBody(exception));
  }
}
