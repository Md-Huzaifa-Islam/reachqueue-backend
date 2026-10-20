import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';
import { Prisma } from '@prisma/client';

import { logger } from '../lib/logger.js';
import { CampaignError } from '../engine/campaigns.js';

/** All errors share one shape: { error: { code, message, details? } }. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export const notFound = (what = 'Resource') => new HttpError(404, 'NOT_FOUND', `${what} not found`);
export const badRequest = (message: string, details?: unknown) =>
  new HttpError(400, 'BAD_REQUEST', message, details);
export const conflict = (message: string, details?: unknown) =>
  new HttpError(409, 'CONFLICT', message, details);

export function errorHandler(err: FastifyError, req: FastifyRequest, reply: FastifyReply) {
  if (hasZodFastifySchemaValidationErrors(err)) {
    return reply.status(400).send({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Request validation failed',
        details: err.validation.map((v) => ({
          path: (v.instancePath || '').replace(/^\//, '').replace(/\//g, '.'),
          message: v.message ?? 'invalid',
        })),
      },
    });
  }
  const e: unknown = err;
  if (e instanceof HttpError) {
    return reply.status(e.status).send({
      error: {
        code: e.code,
        message: e.message,
        ...(e.details !== undefined ? { details: e.details } : {}),
      },
    });
  }
  if (e instanceof CampaignError) {
    return reply
      .status(e.code === 'LAUNCH_BLOCKED' ? 422 : 409)
      .send({ error: { code: e.code, message: e.message, details: e.details } });
  }
  if (e instanceof Prisma.PrismaClientKnownRequestError) {
    if (e.code === 'P2025')
      return reply
        .status(404)
        .send({ error: { code: 'NOT_FOUND', message: 'Resource not found' } });
    if (e.code === 'P2002')
      return reply
        .status(409)
        .send({ error: { code: 'CONFLICT', message: 'Already exists', details: e.meta } });
  }
  const status = err.statusCode ?? 500;
  if (status >= 500) logger.error({ err, url: req.url }, 'request failed');
  return reply.status(status).send({
    error: {
      code: status === 429 ? 'RATE_LIMITED' : status >= 500 ? 'INTERNAL' : 'HTTP_ERROR',
      message: status >= 500 ? 'Internal server error' : err.message,
    },
  });
}

export function paginate(q: { page?: number; pageSize?: number }) {
  const page = Math.max(1, q.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, q.pageSize ?? 25));
  return { page, pageSize, skip: (page - 1) * pageSize, take: pageSize };
}
