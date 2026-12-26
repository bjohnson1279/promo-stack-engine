import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { PromoRule } from 'promo-stack-engine';
import { beforeEach, describe, expect, it } from 'vitest';
import { RuleStore } from '../rule-store.js';
import { cart, NOW, percentOff, startApp, tables, usd, type Harness } from './helpers.js';

let h: Harness;
beforeEach(async () => {
  h = await startApp();
});

const total = async () => (await h.post('quotes', cart())).body.grandTotal.amount;

describe('drafts and versions', () => {
  it('stores a new rule as a draft that no shopper gets', async () => {
    const { status, body } = await h.post('rules', { rule: percentOff('TEN', '10'), limits: { usesPerCustomer: 1 } });
    expect(status).toBe(201);
    expect(body).toMatchObject({
      ruleId: 'TEN', status: 'DRAFT', revision: 1, latestVersion: 1, published: null, updatedBy: 'brenda',
      latest: { version: 1, rule: percentOff('TEN', '10'), limits: { usesPerCustomer: 1 }, createdBy: 'brenda' },
    });
    expect(await total()).toBe('100.00');
  });

  it('refuses an id that is taken', async () => {
    await h.post('rules', { rule: percentOff('TEN', '10') });
    const { status, body } = await h.post('rules', { rule: percentOff('TEN', '20') });
    expect(status).toBe(409);
    expect(body.errors[0].code).toBe('RULE_EXISTS');
  });

  it('keeps the published version live while a newer draft waits', async () => {
    await h.live(percentOff('TEN', '10'));
    const { body } = await h.put('rules/TEN/draft', { rule: percentOff('TEN', '30'), revision: 2 });
    expect(body).toMatchObject({ status: 'LIVE', revision: 3, latestVersion: 2, publishedVersion: 1 });
    expect(body.latest.rule.effect.percent).toBe('30');
    expect(body.published.rule.effect.percent).toBe('10');
    expect(await total()).toBe('90.00');

    await h.post('rules/TEN/publish', { revision: 3 });
    expect(await total()).toBe('70.00');
  });

  it('lets only one of two edits of the same revision through', async () => {
    await h.post('rules', { rule: percentOff('TEN', '10') });
    const edits = await Promise.all(
      ['20', '30', '40', '50'].map((percent) =>
        h.put('rules/TEN/draft', { rule: percentOff('TEN', percent), revision: 1 }),
      ),
    );
    expect(edits.map(({ status }) => status).sort()).toEqual([200, 409, 409, 409]);
    expect((await h.get('rules/TEN')).body.latestVersion).toBe(2);
  });

  it('refuses to change the id of a rule', async () => {
    await h.post('rules', { rule: percentOff('TEN', '10') });
    expect((await h.put('rules/TEN/draft', { rule: percentOff('OTHER', '10'), revision: 1 })).status).toBe(422);
  });

  it('lists the rules of its own store only', async () => {
    const other = await startApp();
    await h.post('rules', { rule: percentOff('B', '10') });
    await h.post('rules', { rule: percentOff('A', '10') });
    await other.live(percentOff('C', '50'));
    expect((await h.get('rules')).body.rules.map(({ ruleId }: { ruleId: string }) => ruleId)).toEqual(['A', 'B']);
    expect((await h.get('rules/C')).status).toBe(404);
    expect(await total()).toBe('100.00');
  });
});

describe('validation', () => {
  it.each<[string, object]>([
    ['a misspelled BOGO cap', {
      rule: {
        ...percentOff('X', '10'),
        effect: { type: 'BOGO', buySku: 'A', buyQuantity: 1, getSku: 'B', getQuantity: 1, maxPerOrdr: 1 },
      },
    }],
    ['a misspelled condition', { rule: percentOff('X', '10', { customerConditons: { firstOrderOnly: true } }) }],
    ['a misspelled cap inside the effect', {
      rule: percentOff('X', '10', { effect: { type: 'PERCENT_OFF_ORDER', percent: '10', maxDiscout: usd('5.00') } }),
    }],
    ['an id that is unsafe in a key', { rule: percentOff('A#B', '10') }],
    ['a misspelled limit', { rule: percentOff('X', '10'), limits: { usesPerCustommer: 1 } }],
    ['empty limits', { rule: percentOff('X', '10'), limits: {} }],
    ['an empty budget', { rule: percentOff('X', '10'), limits: { budget: {} } }],
    ['a budget in fractions of a cent', { rule: percentOff('X', '10'), limits: { budget: { USD: 10.5 } } }],
    ['a limit of zero', { rule: percentOff('X', '10'), limits: { totalUses: 0 } }],
  ])('returns 400 for %s', async (_label, payload) => {
    expect((await h.post('rules', payload)).status).toBe(400);
    expect((await h.get('rules')).body.rules).toEqual([]);
  });

  it('names the unknown field', async () => {
    const { body } = await h.post('rules', { rule: percentOff('X', '10', { stackabel: true }) });
    expect(body.errors).toEqual([expect.objectContaining({ field: 'rule.stackabel', message: 'Unknown field' })]);
  });

  it('refuses a rule that the engine would refuse, since it would break every quote', async () => {
    const tiers = [{ minSubtotal: usd('100.00'), percent: '20' }, { minSubtotal: usd('50.00'), percent: '10' }];
    const { status, body } = await h.post('rules', {
      rule: percentOff('X', '10', { effect: { type: 'TIERED_SPEND', tiers } }),
    });
    expect(status).toBe(422);
    expect(body.detail).toContain('ascending');
  });

  it('needs a gift value to charge to a budget', async () => {
    const gift = (effect: object) => ({
      rule: percentOff('G', '10', { effect: { type: 'FREE_GIFT', sku: 'TOTE', quantity: 1, ...effect } }),
      limits: { budget: { USD: 5000 } },
    });
    expect((await h.post('rules', gift({}))).status).toBe(422);
    expect((await h.post('rules', gift({ value: usd('25.00') }))).status).toBe(201);
  });
});

describe('publish and pause', () => {
  it('publishes to an app that already cached the live rules', async () => {
    const other = await startApp({ storeId: h.storeId });
    expect((await other.post('quotes', cart())).body.grandTotal.amount).toBe('100.00');
    await h.live(percentOff('TEN', '10'));
    expect((await other.post('quotes', cart())).body.grandTotal.amount).toBe('90.00');
    await h.post('rules/TEN/pause');
    expect((await other.post('quotes', cart())).body.grandTotal.amount).toBe('100.00');
  });

  it('refuses to publish anything but the revision that was reviewed', async () => {
    await h.post('rules', { rule: percentOff('TEN', '10') });
    await h.put('rules/TEN/draft', { rule: percentOff('TEN', '90'), revision: 1 });
    const { status, body } = await h.post('rules/TEN/publish', { revision: 1 });
    expect(status).toBe(409);
    expect(body.errors[0].code).toBe('REVISION_CONFLICT');
    expect(await total()).toBe('100.00');
  });

  it('refuses to publish a version that is already live', async () => {
    const { revision } = await h.live(percentOff('TEN', '10'));
    expect((await h.post('rules/TEN/publish', { revision })).body.errors[0].code).toBe('NOTHING_TO_PUBLISH');
  });

  it('pauses twice without an error, and publishes a paused rule again', async () => {
    await h.live(percentOff('TEN', '10'));
    const first = await h.post('rules/TEN/pause');
    expect(first.body).toMatchObject({ status: 'PAUSED', revision: 3 });
    expect((await h.post('rules/TEN/pause')).body.revision).toBe(3);
    expect((await h.post('rules/TEN/publish', { revision: 3 })).body.status).toBe('LIVE');
    expect(await total()).toBe('90.00');
  });

  it('pauses when the client labels its empty body as JSON', async () => {
    await h.live(percentOff('TEN', '10'));
    const headers = { 'content-type': 'application/json' };
    const send = (url: string, payload = '') => h.app.inject({ method: 'POST', url, headers, payload });
    expect((await send('/v1/rules/TEN/pause')).statusCode).toBe(200);
    expect((await send('/v1/rules/TEN/publish')).statusCode).toBe(400);
    expect((await send('/v1/quotes', '{"market": broken')).statusCode).toBe(400);
  });

  it('cannot pause a draft or an unknown rule', async () => {
    await h.post('rules', { rule: percentOff('TEN', '10') });
    expect((await h.post('rules/TEN/pause')).body.errors[0].code).toBe('NOT_LIVE');
    expect((await h.post('rules/NOPE/pause')).status).toBe(404);
  });

  it('handles rules published at the same moment', async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `R${i}`);
    await Promise.all(ids.map((id) => h.live(percentOff(id, '1', { exclusivityGroup: 'G' }))));
    const { body } = await h.get('rules');
    expect(body.rules.every(({ status }: { status: string }) => status === 'LIVE')).toBe(true);
    expect(await total()).toBe('99.00');
  });
});

describe('resume and rollback', () => {
  const edit = async (percent: string, extra: object = {}) => {
    const { revision } = (await h.get('rules/TEN')).body;
    return (await h.put('rules/TEN/draft', { rule: percentOff('TEN', percent), revision, ...extra })).body;
  };
  const code = ({ status, body }: { status: number; body: any }) => [status, body.errors?.[0].code];

  it('resumes a paused rule as it was, and leaves a newer draft alone', async () => {
    await h.live(percentOff('TEN', '10'));
    await h.post('rules/TEN/pause');
    const { revision } = await edit('90');
    const { status, body } = await h.post('rules/TEN/resume', { revision });
    expect(status).toBe(200);
    expect(body).toMatchObject({ status: 'LIVE', revision: revision + 1, publishedVersion: 1, latestVersion: 2 });
    expect(await total()).toBe('90.00');
    // The draft can still go live, on purpose
    await h.post('rules/TEN/publish', { revision: body.revision });
    expect(await total()).toBe('10.00');
  });

  it('resumes only a paused rule, at the revision that was reviewed', async () => {
    await h.post('rules', { rule: percentOff('TEN', '10') });
    expect(code(await h.post('rules/TEN/resume', { revision: 1 }))).toEqual([409, 'NOT_PAUSED']);
    await h.post('rules/TEN/publish', { revision: 1 });
    expect(code(await h.post('rules/TEN/resume', { revision: 2 }))).toEqual([409, 'NOT_PAUSED']);
    await h.post('rules/TEN/pause');
    expect(code(await h.post('rules/TEN/resume', { revision: 2 }))).toEqual([409, 'REVISION_CONFLICT']);
    expect(await total()).toBe('100.00');
  });

  it('puts an older version back live, and keeps the newer one', async () => {
    await h.live(percentOff('TEN', '10'));
    const { revision } = await edit('90');
    const published = await h.post('rules/TEN/publish', { revision });
    expect(await total()).toBe('10.00');

    const { body } = await h.post('rules/TEN/publish', { revision: published.body.revision, version: 1 });
    expect(body).toMatchObject({ status: 'LIVE', publishedVersion: 1, latestVersion: 2 });
    expect(await total()).toBe('90.00');
    expect(code(await h.post('rules/TEN/publish', { revision: body.revision, version: 1 }))).toEqual([409, 'NOTHING_TO_PUBLISH']);
  });

  it('puts an older version of a paused rule live', async () => {
    await h.live(percentOff('TEN', '10'));
    await h.post('rules/TEN/publish', { revision: (await edit('90')).revision });
    const { revision } = (await h.post('rules/TEN/pause')).body;
    await h.post('rules/TEN/publish', { revision, version: 1 });
    expect(await total()).toBe('90.00');
  });

  it('refuses a version that does not exist, and a stale revision', async () => {
    const { revision } = await h.live(percentOff('TEN', '10'));
    expect(code(await h.post('rules/TEN/publish', { revision, version: 2 }))).toEqual([404, 'VERSION_NOT_FOUND']);
    expect(code(await h.post('rules/TEN/preview', cart({ version: 2 })))).toEqual([404, 'VERSION_NOT_FOUND']);
    await edit('20');
    expect(code(await h.post('rules/TEN/publish', { revision, version: 1 }))).toEqual([409, 'REVISION_CONFLICT']);
    expect(await total()).toBe('90.00');
  });

  it('lets only one of a resume, a rollback, and an edit through', async () => {
    await h.live(percentOff('TEN', '10'));
    await h.post('rules/TEN/publish', { revision: (await edit('20')).revision });
    const { revision } = (await h.post('rules/TEN/pause')).body;
    const outcomes = await Promise.all([
      h.post('rules/TEN/resume', { revision }),
      h.post('rules/TEN/publish', { revision, version: 1 }),
      h.put('rules/TEN/draft', { rule: percentOff('TEN', '30'), revision }),
    ]);
    expect(outcomes.map(({ status }) => status).sort()).toEqual([200, 409, 409]);
  });

  it('moves the counters to the limits of the version, and keeps what was used', async () => {
    const left = async () => (await h.get('rules/TEN')).body.left.usesLeft;
    await h.live(percentOff('TEN', '10'), { totalUses: 100 });
    await h.post('rules/TEN/publish', { revision: (await edit('10', { limits: { totalUses: 500 } })).revision });
    await h.take('TEN', { uses: 30 });
    const paused = await h.post('rules/TEN/pause');
    const resumed = await h.post('rules/TEN/resume', { revision: paused.body.revision });
    expect(await left()).toBe(470);
    await h.post('rules/TEN/publish', { revision: resumed.body.revision, version: 1 });
    expect(await left()).toBe(70);
  });

  it('previews an older version', async () => {
    await h.live(percentOff('TEN', '10'));
    await h.post('rules/TEN/publish', { revision: (await edit('90')).revision });
    const { body } = await h.post('rules/TEN/preview', cart({ version: 1 }));
    expect([body.legacyResult, body.candidateResult].map(({ grandTotal }) => grandTotal.amount)).toEqual(['10.00', '90.00']);
  });

  it('warns about the version that went live, not about a newer draft', async () => {
    await h.live(percentOff('OTHER', '5', { code: 'SAVE' }));
    await h.live(percentOff('TEN', '10'));
    await h.post('rules/TEN/pause');
    const { revision } = await edit('10', { rule: percentOff('TEN', '10', { code: 'SAVE' }) });
    const { body } = await h.post('rules/TEN/resume', { revision });
    expect(body.warnings).toEqual([]);
  });

  it('lists the versions, newest first, with who published each and when', async () => {
    await h.live(percentOff('TEN', '10'));
    await edit('90');
    const { body } = await h.get('rules/TEN/versions');
    expect(body.versions).toEqual([
      { version: 2, rule: percentOff('TEN', '90'), createdAt: NOW, createdBy: 'brenda' },
      { version: 1, rule: percentOff('TEN', '10'), createdAt: NOW, createdBy: 'brenda', publishedAt: NOW, publishedBy: 'brenda' },
    ]);
    expect(body).not.toHaveProperty('nextBefore');
    expect((await h.get('rules/NOPE/versions')).status).toBe(404);
    expect((await h.get('rules/TEN/versions?before=x')).status).toBe(400);
  });

  it('pages through a long list of versions', async () => {
    await h.post('rules', { rule: percentOff('TEN', '1') });
    for (let revision = 1; revision <= 51; revision += 1) {
      await h.put('rules/TEN/draft', { rule: percentOff('TEN', '1'), revision });
    }
    const first = (await h.get('rules/TEN/versions')).body;
    expect([first.versions.length, first.versions[0].version, first.nextBefore]).toEqual([50, 52, 3]);
    const second = (await h.get('rules/TEN/versions?before=3')).body;
    expect(second.versions.map(({ version }: { version: number }) => version)).toEqual([2, 1]);
    expect(second).not.toHaveProperty('nextBefore');
  });
});

describe('counters', () => {
  const left = async () => (await h.get('rules/TEN')).body.left;
  const relimit = async (limits?: object) => {
    const { revision } = (await h.get('rules/TEN')).body;
    const saved = await h.put('rules/TEN/draft', { rule: percentOff('TEN', '10'), revision, ...(limits ? { limits } : {}) });
    return h.post('rules/TEN/publish', { revision: saved.body.revision });
  };

  it('starts full on publish, not when the draft is saved', async () => {
    const { body } = await h.post('rules', {
      rule: percentOff('TEN', '10'), limits: { totalUses: 100, budget: { USD: 5000, EUR: 4000 } },
    });
    expect(body.left).toEqual({ budgetLeft: {} });
    await h.post('rules/TEN/publish', { revision: 1 });
    expect(await left()).toEqual({ usesLeft: 100, budgetLeft: { USD: 5000, EUR: 4000 } });
  });

  it('keeps what was used when a limit is raised or lowered', async () => {
    await h.live(percentOff('TEN', '10'), { totalUses: 100, budget: { USD: 5000 } });
    await h.take('TEN', { uses: 30, cents: 3000 });
    await relimit({ totalUses: 150, budget: { USD: 2000 } });
    expect(await left()).toEqual({ usesLeft: 120, budgetLeft: { USD: -1000 } });
  });

  it('adds and drops limits', async () => {
    await h.live(percentOff('TEN', '10'), { totalUses: 100 });
    await relimit({ budget: { USD: 700 } });
    expect(await left()).toEqual({ budgetLeft: { USD: 700 } });
    await relimit();
    expect(await left()).toEqual({ budgetLeft: {} });
  });

  it('goes on from the old count when a dropped limit returns', async () => {
    await h.live(percentOff('TEN', '10'), { totalUses: 100, budget: { USD: 5000 } });
    await h.take('TEN', { uses: 30, cents: 3000 });
    await relimit();
    await relimit({ totalUses: 110, budget: { USD: 5000 } });
    expect(await left()).toEqual({ usesLeft: 80, budgetLeft: { USD: 2000 } });
  });

  it('keeps its bookkeeping out of the API', async () => {
    await h.live(percentOff('TEN', '10'), { totalUses: 100 });
    expect((await h.get('rules/TEN')).body).not.toHaveProperty('counted');
    expect((await h.get('rules')).body.rules[0]).not.toHaveProperty('counted');
  });

  it('does not refill when a paused rule goes live again', async () => {
    await h.live(percentOff('TEN', '10'), { totalUses: 100 });
    await h.take('TEN', { uses: 40 });
    const { body } = await h.post('rules/TEN/pause');
    await h.post('rules/TEN/publish', { revision: body.revision });
    expect(await left()).toMatchObject({ usesLeft: 60 });
  });
});

describe('preview', () => {
  it('compares the live rules with and without the draft', async () => {
    await h.live(percentOff('TEN', '10'));
    await h.live(percentOff('FIVE', '5', { priority: 20 }));
    await h.put('rules/TEN/draft', { rule: percentOff('TEN', '20'), revision: 2 });
    const { status, body } = await h.post('rules/TEN/preview', cart());
    expect(status).toBe(200);
    expect(body.legacyResult.grandTotal.amount).toBe('85.50');
    expect(body.candidateResult.grandTotal.amount).toBe('76.00');
    expect(body.grandTotalDelta.amount).toBe('-9.50');
    expect(await total()).toBe('85.50');
  });

  it('can look ahead to a rule that has not started', async () => {
    await h.post('rules', { rule: percentOff('SOON', '10', { startsAt: '2027-01-01T00:00:00Z' }) });
    const at = async (asOf?: string) =>
      (await h.post('rules/SOON/preview', cart(asOf ? { asOf } : {}))).body.candidateResult.grandTotal.amount;
    expect(await at()).toBe('100.00');
    expect(await at('2027-01-02T00:00:00Z')).toBe('90.00');
  });
});

describe('transaction conflicts', () => {
  // DynamoDB Local never reports these, so the client is replaced
  const conflict = () =>
    new TransactionCanceledException({
      message: 'cancelled', $metadata: {}, CancellationReasons: [{ Code: 'None' }, { Code: 'TransactionConflict' }],
    });
  const create = async (failures: number) => {
    let calls = 0;
    const send = async () => {
      calls += 1;
      if (calls <= failures) {
        throw conflict();
      }
      return {};
    };
    const store = new RuleStore({ send } as unknown as DynamoDBDocumentClient, tables, () => new Date());
    const rule = percentOff('TEN', '10') as PromoRule;
    const outcome = await store.create({ storeId: 's', actor: 'a' }, { rule }).then(() => 'saved', (error) => error.name);
    return { calls, outcome };
  };

  it('are retried a few times, then reported', async () => {
    expect(await create(2)).toEqual({ calls: 3, outcome: 'saved' });
    expect(await create(99)).toEqual({ calls: 5, outcome: 'TransactionCanceledException' });
  });
});
