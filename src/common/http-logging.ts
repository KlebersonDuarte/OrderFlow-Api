import {
  ArgumentsHost,
  Catch,
  HttpException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import type { NextFunction, Request as ExpressRequest, Response as ExpressResponse } from 'express';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const logger = new Logger('HTTP');

export function logRequest(request: ExpressRequest, response: ExpressResponse, next: NextFunction) {
  const requestId = randomUUID();
  const started = performance.now();
  response.setHeader('X-Request-Id', requestId);
  response.once('close', () => {
    const aborted = !response.writableFinished;
    const entry = {
      event: aborted ? 'http.aborted' : 'http.completed',
      requestId,
      method: request.method,
      route: request.route?.path === '*path' ? 'unmatched' : (request.route?.path ?? 'unmatched'),
      status: aborted ? null : response.statusCode,
      durationMs: Math.round(performance.now() - started),
    };
    if (aborted || response.statusCode >= 400) logger.warn(entry);
    else logger.log(entry);
  });
  next();
}

@Catch()
export class HttpErrorFilter extends BaseExceptionFilter {
  catch(error: unknown, host: ArgumentsHost) {
    if (error instanceof HttpException) return super.catch(error, host);
    // Driver errors may contain SQL, request data or connection details.
    const response = host.switchToHttp().getResponse<ExpressResponse>();
    logger.error({ event: 'http.unhandled_error', requestId: response.getHeader('X-Request-Id') });
    super.catch(new InternalServerErrorException('Erro interno do servidor.'), host);
  }
}
