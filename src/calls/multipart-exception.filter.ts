import {
  ArgumentsHost,
  BadRequestException,
  Catch,
  ExceptionFilter,
  HttpStatus,
} from '@nestjs/common';
import { Response } from 'express';

/**
 * @nestjs/platform-express wraps any non-MulterError busboy failure as
 * `BadRequestException("Multipart: " + error.message)`. In practice this is
 * almost always "Unexpected end of form": the client's connection dropped
 * (or the request was aborted) before the multipart body's closing boundary
 * arrived. That raw parser string means nothing to an end user, so replace
 * it with actionable guidance while leaving every other BadRequestException
 * in this controller untouched.
 */
@Catch(BadRequestException)
export class MultipartExceptionFilter implements ExceptionFilter {
  catch(exception: BadRequestException, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>();
    const message = exception.message;

    if (typeof message === 'string' && message.startsWith('Multipart:')) {
      response.status(HttpStatus.BAD_REQUEST).json({
        error: {
          error_code: 'upload_incomplete',
          message:
            'The audio file did not finish uploading — the connection may have dropped partway through. Please check your network connection and try again.',
          detail: message,
        },
      });
      return;
    }

    response.status(exception.getStatus()).json(exception.getResponse());
  }
}
