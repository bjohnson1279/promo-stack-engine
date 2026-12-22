import type { FastifyReply } from 'fastify';

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

export interface ProblemFieldError {
  readonly field: string;
  readonly message: string;
  readonly code?: string;
}

export interface ProblemDetails {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail: string;
  readonly instance: string;
  readonly errors?: readonly ProblemFieldError[];
}

export function createProblemDetails(params: ProblemDetails): ProblemDetails {
  return {
    type: params.type,
    title: params.title,
    status: params.status,
    detail: params.detail,
    instance: params.instance,
    ...(params.errors !== undefined && params.errors.length > 0
      ? { errors: params.errors }
      : {}),
  };
}

export function sendProblem(reply: FastifyReply, problem: ProblemDetails): FastifyReply {
  return reply
    .code(problem.status)
    .header('content-type', `${PROBLEM_CONTENT_TYPE}; charset=utf-8`)
    .send(problem);
}
