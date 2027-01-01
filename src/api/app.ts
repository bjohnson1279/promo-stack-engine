import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { calculate, diff } from '../domain/engine.js';
import { checkRules } from '../domain/rule-check.js';
import { registerErrorHandlers } from './error-handler.js';
import {
  HealthResponseSchema,
  ProblemDetailsSchema,
  PromoDiffInputSchema,
  PromoDiffResultSchema,
  PromoEvaluationInputSchema,
  PromoEvaluationResultSchema,
  RuleCheckInputSchema,
  RuleCheckResultSchema,
} from './schemas.js';

export { registerErrorHandlers } from './error-handler.js';
export {
  PROBLEM_CONTENT_TYPE,
  createProblemDetails,
  sendProblem,
  type ProblemDetails,
  type ProblemFieldError,
} from './problem.js';

export interface BuildAppOptions {
  readonly logger?: FastifyServerOptions['logger'];
  readonly enableDocs?: boolean;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const enableDocs = options.enableDocs ?? process.env['ENABLE_DOCS'] !== 'false';

  const app = Fastify({
    logger: options.logger ?? false,
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  if (enableDocs) {
    await app.register(swagger, {
      openapi: {
        openapi: '3.1.0',
        info: {
          title: 'Promo Stack Engine API',
          description:
            'Stateless, zero-I/O promotional stacking and rule-evaluation engine with deterministic calculate() and shadow-validation diff() endpoints.',
          version: '1.0.0',
        },
        tags: [
          { name: 'System', description: 'Health and operational endpoints' },
          { name: 'Promotions', description: 'Deterministic evaluation and shadow diff endpoints' },
        ],
      },
      transform: jsonSchemaTransform,
    });

    await app.register(swaggerUi, {
      routePrefix: '/docs',
      uiConfig: {
        docExpansion: 'list',
        deepLinking: false,
      },
    });
  }

  registerErrorHandlers(app);

  const typedApp = app.withTypeProvider<ZodTypeProvider>();

  typedApp.get(
    '/health',
    {
      schema: {
        tags: ['System'],
        summary: 'Health check',
        response: {
          200: HealthResponseSchema,
        },
      },
    },
    async () => ({
      status: 'ok' as const,
      service: 'promo-stack-engine' as const,
      version: '1.0.0',
    }),
  );

  typedApp.post(
    '/v1/promotions/evaluate',
    {
      schema: {
        tags: ['Promotions'],
        summary: 'Evaluate promotional stacking rules deterministically',
        body: PromoEvaluationInputSchema,
        response: {
          200: PromoEvaluationResultSchema,
          400: ProblemDetailsSchema,
          422: ProblemDetailsSchema,
        },
      },
    },
    async (request) => {
      return calculate(request.body);
    },
  );

  typedApp.post(
    '/v1/promotions/diff',
    {
      schema: {
        tags: ['Promotions'],
        summary: 'Shadow-validate candidate promotional rules against legacy rules',
        body: PromoDiffInputSchema,
        response: {
          200: PromoDiffResultSchema,
          400: ProblemDetailsSchema,
          422: ProblemDetailsSchema,
        },
      },
    },
    async (request) => {
      const { legacyRules, candidateRules, ...baseInput } = request.body;
      return diff(baseInput, legacyRules, candidateRules);
    },
  );

  typedApp.post(
    '/v1/promotions/check',
    {
      schema: {
        tags: ['Promotions'],
        summary: 'Check a rule set for likely mistakes, without a cart',
        body: RuleCheckInputSchema,
        response: {
          200: RuleCheckResultSchema,
          400: ProblemDetailsSchema,
          422: ProblemDetailsSchema,
        },
      },
    },
    async (request) => ({ findings: checkRules(request.body) }),
  );

  return app;
}
