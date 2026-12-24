import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import Fastify, { type FastifyInstance, type FastifyRequest, type FastifyServerOptions } from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import {
  createProblemDetails,
  CustomerDetailsSchema,
  diff,
  PromoEvaluationInputSchema,
  registerErrorHandlers,
  sendProblem,
} from 'promo-stack-engine';
import { z } from 'zod';
import { LimitsSchema, RuleIdSchema, StoredRuleSchema, type RuleDefinition } from './definition.js';
import { ServiceError } from './errors.js';
import { priceCart, visibleRejections } from './quote.js';
import { LiveRulesCache, RuleStore, type Caller, type RuleHead } from './rule-store.js';
import type { TableNames } from './tables.js';
import { UsageStore } from './usage-store.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set before any route under /v1 runs. */
    caller: Caller;
  }
}

export interface AppOptions {
  readonly client: DynamoDBClient;
  readonly tables: TableNames;
  /**
   * Works out the caller from verified credentials. There is no default, so the
   * service cannot start without someone deciding how callers are identified.
   */
  readonly identify: (request: FastifyRequest) => Caller | Promise<Caller>;
  readonly now?: () => Date;
  readonly logger?: FastifyServerOptions['logger'];
}

const PROBLEM_BASE_URI = 'https://promo-stack-engine.dev/problems';
const BODY_LIMIT_BYTES = 256 * 1024;

const RevisionSchema = z.number().int().positive();
const RuleParams = z.object({ ruleId: RuleIdSchema });
const DefinitionSchema = z.strictObject({ rule: StoredRuleSchema, limits: LimitsSchema.optional() });

// Strict, so a misspelled field such as "code" is an error instead of a silently missing discount
const cartFields = PromoEvaluationInputSchema.omit({ asOf: true, rules: true, customer: true }).shape;
const QuoteSchema = z.strictObject({
  ...cartFields,
  customer: CustomerDetailsSchema.extend({ id: z.string().min(1).max(256).optional() }).optional(),
});
const PreviewSchema = z.strictObject({
  ...cartFields,
  customer: CustomerDetailsSchema.optional(),
  /** Defaults to now. Set it to preview a rule that has not started yet. */
  asOf: PromoEvaluationInputSchema.shape.asOf.optional(),
});

export async function buildApp(options: AppOptions): Promise<FastifyInstance> {
  const now = options.now ?? (() => new Date());
  const db = DynamoDBDocumentClient.from(options.client, { marshallOptions: { removeUndefinedValues: true } });
  const rules = new RuleStore(db, options.tables, now);
  const usage = new UsageStore(db, options.tables);
  const live = new LiveRulesCache(rules);

  const app = Fastify({ logger: options.logger ?? false, bodyLimit: BODY_LIMIT_BYTES });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerErrorHandlers(app);

  // Many clients label an empty body as JSON, which Fastify refuses. A pause has no body, and must not fail on that
  const parseJson = app.getDefaultJsonParser('error', 'error');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
    if (body === '') {
      done(null, undefined);
    } else {
      void parseJson(request, body as string, done);
    }
  });

  app.get('/health', async () => ({ status: 'ok', service: 'promo-service' }));

  await app.register(async (scope) => {
    scope.setErrorHandler((error, request, reply) => {
      if (!(error instanceof ServiceError)) {
        // Everything else gets the engine's handling, one level up
        throw error;
      }
      return sendProblem(
        reply,
        createProblemDetails({
          type: `${PROBLEM_BASE_URI}/${error.code.toLowerCase().replaceAll('_', '-')}`,
          title: error.title,
          status: error.status,
          detail: error.message,
          instance: request.url,
          errors: [{ field: 'rule', message: error.message, code: error.code }],
        }),
      );
    });

    // Runs before the body is read, so an unknown caller learns nothing from validation errors
    scope.decorateRequest('caller');
    scope.addHook('onRequest', async (request) => {
      request.caller = await options.identify(request);
    });

    const describeRule = async (storeId: string, head: RuleHead) => {
      const { latestVersion, publishedVersion } = head;
      const [latest, published, left] = await Promise.all([
        rules.getVersion(storeId, head.ruleId, latestVersion),
        publishedVersion !== undefined && publishedVersion !== latestVersion
          ? rules.getVersion(storeId, head.ruleId, publishedVersion)
          : undefined,
        usage.getTotal(storeId, head.ruleId),
      ]);
      return { ...head, latest, published: publishedVersion === latestVersion ? latest : (published ?? null), left };
    };

    const v1 = scope.withTypeProvider<ZodTypeProvider>();

    v1.get('/v1/rules', async (request) => {
      const { storeId } = request.caller;
      return { rules: await rules.list(storeId) };
    });

    v1.post('/v1/rules', { schema: { body: DefinitionSchema } }, async (request, reply) => {
      const { caller } = request;
      const head = await rules.create(caller, request.body);
      return reply.code(201).send(await describeRule(caller.storeId, head));
    });

    v1.get('/v1/rules/:ruleId', { schema: { params: RuleParams } }, async (request) => {
      const { storeId } = request.caller;
      return describeRule(storeId, await rules.getHead(storeId, request.params.ruleId));
    });

    v1.put(
      '/v1/rules/:ruleId/draft',
      { schema: { params: RuleParams, body: DefinitionSchema.extend({ revision: RevisionSchema }) } },
      async (request) => {
        const { caller } = request;
        const { revision, ...definition } = request.body;
        if (definition.rule.id !== request.params.ruleId) {
          throw new ServiceError('INVALID_RULE', 'A rule cannot change its id. Create a new rule instead');
        }
        return describeRule(caller.storeId, await rules.saveDraft(caller, definition, revision));
      },
    );

    v1.post(
      '/v1/rules/:ruleId/publish',
      { schema: { params: RuleParams, body: z.strictObject({ revision: RevisionSchema }) } },
      async (request) => {
        const { caller } = request;
        const head = await rules.publish(caller, request.params.ruleId, request.body.revision);
        request.log.info({ ...caller, ruleId: head.ruleId, version: head.publishedVersion }, 'Rule published');
        return describeRule(caller.storeId, head);
      },
    );

    v1.post('/v1/rules/:ruleId/pause', { schema: { params: RuleParams } }, async (request) => {
      const { caller } = request;
      const head = await rules.pause(caller, request.params.ruleId);
      request.log.info({ ...caller, ruleId: head.ruleId }, 'Rule paused');
      return describeRule(caller.storeId, head);
    });

    v1.post(
      '/v1/rules/:ruleId/preview',
      { schema: { params: RuleParams, body: PreviewSchema } },
      async (request) => {
        const { storeId } = request.caller;
        const { ruleId } = request.params;
        const head = await rules.getHead(storeId, ruleId);
        const [draft, current] = await Promise.all([
          rules.getVersion(storeId, ruleId, head.latestVersion),
          live.get(storeId),
        ]);
        const { asOf = now().toISOString(), ...cart } = request.body;
        const toRules = (definitions: readonly RuleDefinition[]) => definitions.map(({ rule }) => rule);
        return diff({ ...cart, asOf }, toRules(current), [
          ...toRules(current).filter(({ id }) => id !== ruleId),
          draft.rule,
        ]);
      },
    );

    v1.post('/v1/quotes', { schema: { body: QuoteSchema } }, async (request) => {
      const { storeId } = request.caller;
      // The time is the server's, so a caller cannot reach an offer that is over
      const cart = { ...request.body, asOf: now().toISOString() };
      const definitions = await live.get(storeId);
      const { result, unavailable } = await priceCart(cart, definitions, {
        getTotal: (ruleId) => usage.getTotal(storeId, ruleId),
        getCustomerUses: (customerId, ruleId) => usage.getCustomerUses(storeId, customerId, ruleId),
      });
      // The audit trail names every live rule, so it stays here
      const { auditTrail: _auditTrail, ...totals } = result;
      return { ...totals, rejectedPromos: visibleRejections(result, definitions, cart.codes), unavailable };
    });
  });

  return app;
}
