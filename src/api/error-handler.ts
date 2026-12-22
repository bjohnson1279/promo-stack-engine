import type { FastifyError, FastifyInstance } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';
import { DomainValidationError } from '../domain/types.js';
import {
  createProblemDetails,
  sendProblem,
  type ProblemFieldError,
} from './problem.js';

const PROBLEM_BASE_URI = 'https://promo-stack-engine.dev/problems';

export function registerErrorHandlers(app: FastifyInstance): void {
  app.setNotFoundHandler((request, reply) => {
    return sendProblem(
      reply,
      createProblemDetails({
        type: `${PROBLEM_BASE_URI}/not-found`,
        title: 'Not Found',
        status: 404,
        detail: `Route ${request.method} ${request.url} was not found`,
        instance: request.url,
      }),
    );
  });

  app.setErrorHandler((error: FastifyError | Error, request, reply) => {
    // 1. Zod / Fastify schema validation errors -> 400
    if (hasZodFastifySchemaValidationErrors(error)) {
      const errors: ProblemFieldError[] = error.validation.map((issue) => ({
        field: issue.instancePath.replace(/^\//, '').replace(/\//g, '.') || 'body',
        message: issue.message ?? 'Invalid value',
        ...(issue.keyword ? { code: issue.keyword } : {}),
      }));

      return sendProblem(
        reply,
        createProblemDetails({
          type: `${PROBLEM_BASE_URI}/validation-error`,
          title: 'Validation Error',
          status: 400,
          detail: 'Request payload failed schema validation',
          instance: request.url,
          errors,
        }),
      );
    }

    const fastifyError = error as FastifyError;

    // 2. Malformed JSON or generic Fastify validation error -> 400
    if (
      fastifyError.code === 'FST_ERR_CTP_INVALID_JSON_BODY' ||
      (error instanceof SyntaxError && fastifyError.statusCode === 400)
    ) {
      return sendProblem(
        reply,
        createProblemDetails({
          type: `${PROBLEM_BASE_URI}/malformed-json`,
          title: 'Malformed JSON',
          status: 400,
          detail: error.message || 'Request body contains malformed JSON',
          instance: request.url,
        }),
      );
    }

    if (fastifyError.code === 'FST_ERR_VALIDATION' || fastifyError.validation) {
      const errors: ProblemFieldError[] = (fastifyError.validation ?? []).map((issue) => ({
        field: issue.instancePath.replace(/^\//, '').replace(/\//g, '.') || 'body',
        message: issue.message ?? 'Invalid value',
        ...(issue.keyword ? { code: issue.keyword } : {}),
      }));

      return sendProblem(
        reply,
        createProblemDetails({
          type: `${PROBLEM_BASE_URI}/validation-error`,
          title: 'Validation Error',
          status: 400,
          detail: 'Request failed validation',
          instance: request.url,
          errors,
        }),
      );
    }

    // 3. Domain validation errors -> 422
    if (error instanceof DomainValidationError) {
      return sendProblem(
        reply,
        createProblemDetails({
          type: `${PROBLEM_BASE_URI}/domain-validation-error`,
          title: 'Unprocessable Entity',
          status: 422,
          detail: error.message,
          instance: request.url,
          errors: [{ field: 'domain', message: error.message, code: error.code }],
        }),
      );
    }

    // 4. Other 4xx client errors from Fastify (e.g. unsupported media type)
    if (
      typeof fastifyError.statusCode === 'number' &&
      fastifyError.statusCode >= 400 &&
      fastifyError.statusCode < 500
    ) {
      return sendProblem(
        reply,
        createProblemDetails({
          type: `${PROBLEM_BASE_URI}/client-error`,
          title: fastifyError.name || 'Client Error',
          status: fastifyError.statusCode,
          detail: fastifyError.message,
          instance: request.url,
        }),
      );
    }

    // 5. Unexpected server errors -> 500
    request.log.error({ err: error }, 'Unhandled error processing request');
    return sendProblem(
      reply,
      createProblemDetails({
        type: `${PROBLEM_BASE_URI}/internal-server-error`,
        title: 'Internal Server Error',
        status: 500,
        detail: 'An unexpected error occurred while processing the request',
        instance: request.url,
      }),
    );
  });
}
