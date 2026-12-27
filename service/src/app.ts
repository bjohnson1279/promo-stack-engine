import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import Fastify, { type FastifyInstance, type FastifyRequest, type FastifyServerOptions } from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import {
  checkRules,
  diff,
  type CurrencyCode,
  type RuleFinding,
} from 'promo-stack-engine';
import {
  CustomerDetailsSchema,
  PromoEvaluationInputSchema,
} from 'promo-stack-engine/schemas';
import {
  createProblemDetails,
  registerErrorHandlers,
  sendProblem,
} from 'promo-stack-engine/api';
import { z } from 'zod';
import { ROUTES, type Identity, type Permission } from './access.js';
import { CheckoutService } from './checkout.js';
import { LimitsSchema, RuleIdSchema, StoredRuleSchema, type RuleDefinition } from './definition.js';
import { ServiceError } from './errors.js';
import { LiveRulesCache, RuleStore, type Caller, type RuleHead } from './rule-store.js';
import type { TableNames } from './tables.js';
import { Upkeep } from './upkeep.js';
import { leftOfLimits, UsageStore } from './usage-store.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set before any route under /v1 runs. */
    caller: Caller;
  }
  interface FastifyContextConfig {
    permission?: Permission;
  }
}

export interface AppOptions {
  readonly client: DynamoDBClient;
  readonly tables: TableNames;
  /**
   * Works out the caller, and what they may do, from verified credentials. There is no
   * default, so the service cannot start without someone deciding how callers are identified.
   */
  readonly identify: (request: FastifyRequest) => Identity | Promise<Identity>;
  /** The currency of each market. A market that is not listed is not checked for a mismatch. */
  readonly marketCurrencies?: Readonly<Record<string, CurrencyCode>>;
  readonly now?: () => Date;
  readonly logger?: FastifyServerOptions['logger'];
}

const PROBLEM_BASE_URI = 'https://promo-stack-engine.dev/problems';
const BODY_LIMIT_BYTES = 256 * 1024;
const MAX_HELD_LINES = 300;

const RevisionSchema = z.number().int().positive();
const PublishSchema = z.strictObject({
  revision: RevisionSchema,
  /** Defaults to the latest. Set it to go back to an older version. */
  version: RevisionSchema.optional(),
});
const VersionsQuery = z.strictObject({ before: z.coerce.number().int().positive().max(9_999_999).optional() });
const RuleParams = z.object({ ruleId: RuleIdSchema });
const DefinitionSchema = z.strictObject({ rule: StoredRuleSchema, limits: LimitsSchema.optional() });

// Strict, so a misspelled field such as "code" is an error instead of a silently missing discount
const cartFields = PromoEvaluationInputSchema.omit({ asOf: true, rules: true, customer: true }).shape;
const checkoutCartFields = {
  ...cartFields,
  customer: CustomerDetailsSchema.extend({ id: z.string().min(1).max(256).optional() }).optional(),
};
const CheckoutIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,128}$/, 'Must be 1 to 128 letters, digits, dots, dashes, or underscores');
const CheckoutParams = z.object({ checkoutId: CheckoutIdSchema });
const QuoteSchema = z.strictObject({
  ...checkoutCartFields,
  /** Set it once the checkout has a hold, so that its own hold does not count against it. */
  checkoutId: CheckoutIdSchema.optional(),
});
const HoldSchema = z.strictObject({
  ...checkoutCartFields,
  // The cart and its quote are stored in one database item, which holds at most 400 KB
  items: cartFields.items.max(MAX_HELD_LINES),
  expected: z.strictObject({
    grandTotal: cartFields.shippingCost,
    earnedGifts: z
      .array(
        z.strictObject({
          ruleId: z.string().optional(),
          sku: z.string().min(1),
          quantity: z.number().int().positive(),
        }),
      )
      .default([]),
  }),
});
const PreviewSchema = z.strictObject({
  ...cartFields,
  /** Defaults to the latest. Set it to preview going back to an older version. */
  version: RevisionSchema.optional(),
  customer: CustomerDetailsSchema.optional(),
  /** Defaults to now. Set it to preview a rule that has not started yet. */
  asOf: PromoEvaluationInputSchema.shape.asOf.optional(),
});

export type ServiceOptions = Pick<AppOptions, 'client' | 'tables' | 'now'>;

/** The service without its HTTP layer, for jobs such as expiring holds. */
export function buildServices({ client, tables, now = () => new Date() }: ServiceOptions) {
  const db = DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });
  const rules = new RuleStore(db, tables, now);
  const usage = new UsageStore(db, tables);
  const live = new LiveRulesCache(rules);
  return {
    now,
    rules,
    usage,
    live,
    checkouts: new CheckoutService(db, tables, live, usage, now),
    upkeep: new Upkeep(db, tables, now),
  };
}

export async function buildApp(options: AppOptions): Promise<FastifyInstance> {
  const { now, rules, usage, live, checkouts } = buildServices(options);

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
        {
          ...error.extra,
          ...createProblemDetails({
            type: `${PROBLEM_BASE_URI}/${error.code.toLowerCase().replaceAll('_', '-')}`,
            title: error.title,
            status: error.status,
            detail: error.message,
            instance: request.url,
            errors: [{ field: 'request', message: error.message, code: error.code }],
          }),
        },
      );
    });

    // Runs before the body is read, so an unknown caller learns nothing from validation errors
    scope.decorateRequest('caller');
    scope.addHook('onRequest', async (request) => {
      const { permissions, ...caller } = await options.identify(request);
      const { permission } = request.routeOptions.config;
      if (permission === undefined || !permissions.includes(permission)) {
        throw new ServiceError('FORBIDDEN', 'You may not do this');
      }
      request.caller = caller;
    });
    scope.addHook('onRoute', (route) => {
      // Fastify answers HEAD for every GET, with the same handler
      const method = route.method === 'HEAD' ? 'GET' : String(route.method);
      const permission = (ROUTES as Record<string, Permission>)[`${method} ${route.url}`];
      if (permission === undefined) {
        throw new Error(`${method} ${route.url} is not in ROUTES, so nobody would be allowed to call it`);
      }
      route.config = { ...route.config, permission };
    });

    const describeRule = async (storeId: string, head: RuleHead) => {
      const { counted: _counted, ...view } = head;
      const { latestVersion, publishedVersion } = head;
      const [latest, published, left] = await Promise.all([
        rules.getVersion(storeId, head.ruleId, latestVersion),
        publishedVersion !== undefined && publishedVersion !== latestVersion
          ? rules.getVersion(storeId, head.ruleId, publishedVersion)
          : undefined,
        usage.getTotal(storeId, head.ruleId),
      ]);
      const current = publishedVersion === latestVersion ? latest : (published ?? null);
      return { ...view, latest, published: current, left: leftOfLimits(left, current?.limits) };
    };

    const findProblems = (definitions: readonly RuleDefinition[]): RuleFinding[] =>
      checkRules({
        rules: definitions.map(({ rule }) => rule),
        marketCurrencies: options.marketCurrencies ?? {},
        asOf: now().toISOString(),
        limitedRuleIds: definitions.filter(({ limits }) => limits !== undefined).map(({ rule }) => rule.id),
      });

    /** Adds what the version just saved or put live would run into, or cause, among the live rules. */
    const describeWithWarnings = async (storeId: string, head: RuleHead, changed: 'latest' | 'published') => {
      const [view, current] = await Promise.all([describeRule(storeId, head), live.get(storeId)]);
      const { ruleId } = head;
      const findings = findProblems([...current.filter(({ rule }) => rule.id !== ruleId), view[changed] ?? view.latest]);
      return {
        ...view,
        warnings: findings.filter((finding) => finding.ruleId === ruleId || finding.relatedRuleIds.includes(ruleId)),
      };
    };

    const v1 = scope.withTypeProvider<ZodTypeProvider>();

    v1.get('/v1/rules', async (request) => {
      const { storeId } = request.caller;
      return { rules: (await rules.list(storeId)).map(({ counted: _counted, ...head }) => head) };
    });

    v1.post('/v1/rules', { schema: { body: DefinitionSchema } }, async (request, reply) => {
      const { caller } = request;
      const head = await rules.create(caller, request.body);
      return reply.code(201).send(await describeWithWarnings(caller.storeId, head, 'latest'));
    });

    v1.get('/v1/rules/:ruleId', { schema: { params: RuleParams } }, async (request) => {
      const { storeId } = request.caller;
      return describeRule(storeId, await rules.getHead(storeId, request.params.ruleId));
    });

    v1.get(
      '/v1/rules/:ruleId/versions',
      { schema: { params: RuleParams, querystring: VersionsQuery } },
      async (request) => {
        const { storeId } = request.caller;
        const head = await rules.getHead(storeId, request.params.ruleId);
        return rules.listVersions(storeId, head, request.query.before);
      },
    );

    v1.put(
      '/v1/rules/:ruleId/draft',
      { schema: { params: RuleParams, body: DefinitionSchema.extend({ revision: RevisionSchema }) } },
      async (request) => {
        const { caller } = request;
        const { revision, ...definition } = request.body;
        if (definition.rule.id !== request.params.ruleId) {
          throw new ServiceError('INVALID_RULE', 'A rule cannot change its id. Create a new rule instead');
        }
        return describeWithWarnings(caller.storeId, await rules.saveDraft(caller, definition, revision), 'latest');
      },
    );

    v1.post(
      '/v1/rules/:ruleId/publish',
      { schema: { params: RuleParams, body: PublishSchema } },
      async (request) => {
        const { caller } = request;
        const { revision, version } = request.body;
        const head = await rules.publish(caller, request.params.ruleId, revision, version);
        request.log.info({ ...caller, ruleId: head.ruleId, version: head.publishedVersion }, 'Rule published');
        return describeWithWarnings(caller.storeId, head, 'published');
      },
    );

    v1.post(
      '/v1/rules/:ruleId/resume',
      { schema: { params: RuleParams, body: z.strictObject({ revision: RevisionSchema }) } },
      async (request) => {
        const { caller } = request;
        const head = await rules.resume(caller, request.params.ruleId, request.body.revision);
        request.log.info({ ...caller, ruleId: head.ruleId, version: head.publishedVersion }, 'Rule resumed');
        return describeWithWarnings(caller.storeId, head, 'published');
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
        const { asOf = now().toISOString(), version, ...cart } = request.body;
        const { latestVersion } = await rules.getHead(storeId, ruleId);
        const [candidate, current] = await Promise.all([
          rules.getVersion(storeId, ruleId, version ?? latestVersion),
          live.get(storeId),
        ]);
        const toRules = (definitions: readonly RuleDefinition[]) => definitions.map(({ rule }) => rule);
        return diff({ ...cart, asOf }, toRules(current), [
          ...toRules(current).filter(({ id }) => id !== ruleId),
          candidate.rule,
        ]);
      },
    );

    v1.get('/v1/rule-findings', async (request) => ({
      findings: findProblems(await live.get(request.caller.storeId)),
    }));

    v1.post('/v1/quotes', { schema: { body: QuoteSchema } }, async (request) => {
      const { checkoutId, ...cart } = request.body;
      return checkouts.quote(request.caller.storeId, cart, checkoutId);
    });

    v1.put(
      '/v1/checkouts/:checkoutId/hold',
      { schema: { params: CheckoutParams, body: HoldSchema } },
      async (request) => {
        const { caller } = request;
        const { expected, ...cart } = request.body;
        const held = await checkouts.hold(caller, request.params.checkoutId, { cart, expected });
        request.log.info({ ...caller, checkoutId: held.checkoutId, revision: held.revision }, 'Checkout held');
        return held;
      },
    );

    for (const action of ['confirm', 'release'] as const) {
      v1.post(
        `/v1/checkouts/:checkoutId/${action}`,
        { schema: { params: CheckoutParams, body: z.strictObject({ revision: RevisionSchema }) } },
        async (request) => {
          const { caller } = request;
          const view = await checkouts[action](caller, request.params.checkoutId, request.body.revision);
          request.log.info({ ...caller, checkoutId: view.checkoutId, revision: view.revision }, `Checkout ${action}`);
          return view;
        },
      );
    }
  });

  return app;
}
