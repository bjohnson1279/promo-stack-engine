import { DynamoDBClient, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildApp, buildServices } from '../app.js';
import { HOLD_MINUTES } from '../checkout.js';
import { keys } from '../tables.js';
import { cart, client, connection, db, NOW, percentOff, startApp, tables, usd, type Harness } from './helpers.js';

let h: Harness;
let now: Date;
beforeEach(async () => {
  now = new Date(NOW);
  h = await startApp({ now: () => now });
});

const wait = (minutes: number) => {
  now = new Date(now.getTime() + minutes * 60_000);
};
const by = (id: string) => ({ customer: { id } });
const priced = (amount: string, earnedGifts: object[] = []) => ({ expected: { grandTotal: usd(amount), earnedGifts } });
const hold = (id: string, amount: string, extra: object = {}) =>
  h.put(`checkouts/${id}/hold`, cart({ ...priced(amount), ...extra }));
const confirm = (id: string, revision = 1) => h.post(`checkouts/${id}/confirm`, { revision });
const release = (id: string, revision = 1) => h.post(`checkouts/${id}/release`, { revision });
const expire = () => buildServices({ client, tables, now: () => now }).checkouts.expireHolds();
const left = async (ruleId = 'TEN') => (await h.get(`rules/${ruleId}`)).body.left;
const used = async (customerId: string, ruleId = 'TEN') =>
  (await db.send(new GetCommand({ TableName: tables.usage, Key: keys.customerUse(h.storeId, customerId, ruleId) })))
    .Item?.['used'] ?? 0;
const code = ({ body }: { body: any }) => body.errors?.[0]?.code;
const history = async (id: string) =>
  (
    await db.send(
      new QueryCommand({
        TableName: tables.usage,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :v)',
        ExpressionAttributeValues: { ':pk': keys.checkout(h.storeId, id).PK, ':v': 'V#' },
      }),
    )
  ).Items!;
const range = (n: number) => Array.from({ length: n }, (_, i) => i);
/** Saves and publishes other limits for a live rule. */
const relimit = async (limits?: object) => {
  const { revision } = (await h.get('rules/TEN')).body;
  const draft = { rule: percentOff('TEN', '10'), revision, ...(limits ? { limits } : {}) };
  const saved = await h.put('rules/TEN/draft', draft);
  expect((await h.post('rules/TEN/publish', { revision: saved.body.revision })).status).toBe(200);
};

describe('hold', () => {
  it('takes one use per limit and the discount from the budget', async () => {
    await h.live(percentOff('TEN', '10'), { usesPerCustomer: 1, totalUses: 5, budget: { USD: 5000 } });
    const { status, body } = await hold('c1', '90.00', by('ann'));
    expect(status).toBe(200);
    expect(body).toMatchObject({
      checkoutId: 'c1', status: 'HELD', revision: 1, expiresAt: '2026-06-15T12:15:00.000Z',
      quote: { grandTotal: usd('90.00'), unavailable: [] },
    });
    expect(body).not.toHaveProperty('takes');
    expect(await left()).toEqual({ usesLeft: 4, budgetLeft: { USD: 4000 } });
    expect(await used('ann')).toBe(1);
  });

  it('works for a cart without limited offers', async () => {
    await h.live(percentOff('TEN', '10'));
    expect((await hold('c1', '90.00')).status).toBe(200);
    expect((await confirm('c1')).body.status).toBe('CONFIRMED');
  });

  it('returns the same hold when the request is repeated, also at the same moment', async () => {
    await h.live(percentOff('TEN', '10'), { usesPerCustomer: 1, totalUses: 5 });
    const results = await Promise.all(range(20).map(() => hold('c1', '90.00', by('ann'))));
    expect(new Set(results.map(({ status, body }) => `${status} ${body.revision}`))).toEqual(new Set(['200 1']));
    wait(5);
    expect((await hold('c1', '90.00', by('ann'))).body.expiresAt).toBe('2026-06-15T12:15:00.000Z');
    expect(await left()).toMatchObject({ usesLeft: 4 });
    expect(await used('ann')).toBe(1);
  });

  it('renews a hold that ran out without taking a second use', async () => {
    await h.live(percentOff('TEN', '10'), { usesPerCustomer: 1, totalUses: 1 });
    await hold('c1', '90.00', by('ann'));
    wait(HOLD_MINUTES);
    const { body } = await hold('c1', '90.00', by('ann'));
    expect(body).toMatchObject({ status: 'HELD', revision: 2, expiresAt: '2026-06-15T12:30:00.000Z' });
    expect(await left()).toMatchObject({ usesLeft: 0 });
  });

  it('takes only the difference when the cart changes', async () => {
    await h.live(percentOff('TEN', '10'), { usesPerCustomer: 1, totalUses: 1, budget: { USD: 3000 } });
    await hold('c1', '90.00', by('ann'));
    const items = (quantity: number) => ({ items: [{ sku: 'A', quantity, unitPrice: usd('100.00') }], ...by('ann') });
    expect((await hold('c1', '270.00', items(3))).body).toMatchObject({ revision: 2 });
    expect(await left()).toEqual({ usesLeft: 0, budgetLeft: { USD: 0 } });
    expect((await hold('c1', '180.00', items(2))).body).toMatchObject({ revision: 3 });
    expect(await left()).toEqual({ usesLeft: 0, budgetLeft: { USD: 1000 } });
    expect(await used('ann')).toBe(1);
  });

  it('moves the use when the customer changes', async () => {
    await h.live(percentOff('TEN', '10'), { usesPerCustomer: 1 });
    await hold('c1', '90.00', by('ann'));
    expect((await hold('c1', '90.00', by('bob'))).status).toBe(200);
    expect([await used('ann'), await used('bob')]).toEqual([0, 1]);
  });

  it('gives back an offer that the new cart no longer earns', async () => {
    await h.live(percentOff('TEN', '10', { minSubtotal: usd('50.00') }), { totalUses: 5 });
    await hold('c1', '90.00');
    await hold('c1', '20.00', { items: [{ sku: 'A', quantity: 1, unitPrice: usd('20.00') }] });
    expect(await left()).toMatchObject({ usesLeft: 5 });
  });

  it('refuses another total than the shopper saw, and says why', async () => {
    await h.live(percentOff('TEN', '10'), { totalUses: 1 });
    await hold('c1', '90.00');
    const refused = await hold('c2', '90.00');
    expect(refused.status).toBe(409);
    expect(code(refused)).toBe('PRICE_CHANGED');
    expect(refused.body.quote).toMatchObject({
      grandTotal: usd('100.00'), unavailable: [{ ruleId: 'TEN', reason: 'USAGE_LIMIT_REACHED' }],
    });
    expect((await hold('c2', '100.00')).status).toBe(200);
  });

  it('compares money by value, and refuses a total in another currency', async () => {
    expect((await hold('c1', '100')).status).toBe(200);
    const euros = { expected: { grandTotal: { amount: '100.00', currency: 'EUR' } } };
    expect(code(await hold('c2', '', euros))).toBe('PRICE_CHANGED');
  });

  it('refuses when the gifts differ, even at the same total', async () => {
    await h.live(
      { ...percentOff('MUG', '1'), effect: { type: 'FREE_GIFT', sku: 'MUG-1', quantity: 1 } } as { id: string },
      { totalUses: 1 },
    );
    const missing = await hold('c1', '100.00');
    expect(code(missing)).toBe('PRICE_CHANGED');
    const { earnedGifts } = missing.body.quote;
    expect(earnedGifts).toHaveLength(1);
    expect((await hold('c1', '100.00', priced('100.00', [{ sku: 'MUG-1', quantity: 1 }]))).status).toBe(200);
    const gone = await hold('c2', '100.00', priced('100.00', [{ sku: 'MUG-1', quantity: 1 }]));
    expect(code(gone)).toBe('PRICE_CHANGED');
  });

  it('keeps the old hold when a changed one is refused', async () => {
    await h.live(percentOff('TEN', '10'), { totalUses: 1 });
    await hold('c1', '90.00');
    expect(code(await hold('c1', '85.00'))).toBe('PRICE_CHANGED');
    expect((await confirm('c1')).body).toMatchObject({ status: 'CONFIRMED', revision: 1 });
  });

  it('refuses a confirmed checkout', async () => {
    await hold('c1', '100.00');
    await confirm('c1');
    expect(code(await hold('c1', '100.00'))).toBe('CHECKOUT_CONFIRMED');
  });

  it.each<[string, string, object]>([
    ['no expected total', 'c1', { expected: undefined }],
    ['an unknown field', 'c1', { asOf: NOW }],
    ['a bad checkout id', 'a%20b', {}],
    ['more than 300 lines', 'c1', {
      items: range(301).map((i) => ({ sku: `S${i}`, quantity: 1, unitPrice: usd('1.00') })),
    }],
  ])('returns 400 for %s', async (_label, id, extra) => {
    expect((await hold(id, '100.00', extra)).status).toBe(400);
  });

  it('stores the largest cart it accepts', async () => {
    const items = range(300).map((i) => ({ sku: `SKU-${i}-${'x'.repeat(50)}`, quantity: 1, unitPrice: usd('1.00') }));
    await h.live(percentOff('TEN', '10'), { totalUses: 5 });
    expect((await hold('c1', '270.00', { items })).status).toBe(200);
  });
});

describe('quote for a checkout', () => {
  it('does not count its own hold against it', async () => {
    await h.live(percentOff('TEN', '10'), { usesPerCustomer: 1, totalUses: 1, budget: { USD: 1000 } });
    await hold('c1', '90.00', by('ann'));
    const total = async (extra: object) => (await h.post('quotes', cart(extra))).body.grandTotal.amount;
    expect(await total({ ...by('ann'), checkoutId: 'c1' })).toBe('90.00');
    expect(await total(by('ann'))).toBe('100.00');
    expect(await total({ ...by('ann'), checkoutId: 'other' })).toBe('100.00');
  });
});

describe('confirm', () => {
  it('keeps the uses, and does so once', async () => {
    await h.live(percentOff('TEN', '10'), { usesPerCustomer: 1, totalUses: 5 });
    await hold('c1', '90.00', by('ann'));
    const results = await Promise.all(range(10).map(() => confirm('c1')));
    expect(results.map(({ status, body }) => [status, body.status])).toEqual(range(10).map(() => [200, 'CONFIRMED']));
    wait(HOLD_MINUTES + 1);
    await expire();
    expect((await confirm('c1')).body.status).toBe('CONFIRMED');
    expect(await left()).toMatchObject({ usesLeft: 4 });
    expect(await used('ann')).toBe(1);
  });

  it('refuses an unknown checkout, a replaced hold, and a released one', async () => {
    expect((await confirm('nope')).status).toBe(404);
    await hold('c1', '100.00');
    await hold('c1', '100.00', by('ann'));
    expect(code(await confirm('c1', 1))).toBe('HOLD_CHANGED');
    await release('c1', 2);
    expect(code(await confirm('c1', 2))).toBe('CHECKOUT_RELEASED');
  });

  it('honors a price that has changed during the hold', async () => {
    await h.live(percentOff('TEN', '10'), { totalUses: 5 });
    await hold('c1', '90.00');
    await h.post('rules/TEN/pause');
    expect((await confirm('c1')).body).toMatchObject({ status: 'CONFIRMED', quote: { grandTotal: usd('90.00') } });
  });

  it('takes the uses again when it comes after expiry', async () => {
    await h.live(percentOff('TEN', '10'), { usesPerCustomer: 1, totalUses: 1 });
    await hold('c1', '90.00', by('ann'));
    wait(HOLD_MINUTES);
    await expire();
    expect(await left()).toMatchObject({ usesLeft: 1 });
    expect((await confirm('c1')).body).toMatchObject({ status: 'CONFIRMED', revision: 1 });
    expect(await left()).toMatchObject({ usesLeft: 0 });
    expect(await used('ann')).toBe(1);
  });

  it('takes the last use again once, however many late confirms arrive', async () => {
    await h.live(percentOff('TEN', '10'), { usesPerCustomer: 1, totalUses: 1 });
    await hold('c1', '90.00', by('ann'));
    wait(HOLD_MINUTES);
    await expire();
    const results = await Promise.all(range(20).map(() => confirm('c1')));
    expect(results.map(({ status }) => status)).toEqual(range(20).map(() => 200));
    expect(await left()).toMatchObject({ usesLeft: 0 });
  });

  it.each<[string, () => Promise<unknown>]>([
    ['is used up', () => hold('c2', '90.00')],
    ['is paused', () => h.post('rules/TEN/pause')],
  ])('fails after expiry when the offer %s', async (_label, change) => {
    await h.live(percentOff('TEN', '10'), { totalUses: 1 });
    await hold('c1', '90.00');
    wait(HOLD_MINUTES);
    await expire();
    await change();
    const late = await confirm('c1');
    expect(late.status).toBe(409);
    expect(code(late)).toBe('HOLD_EXPIRED');
    expect(late.body.quote.grandTotal).toEqual(usd('100.00'));
    // The shopper can still agree to the new price
    expect((await hold('c1', '100.00')).status).toBe(200);
  });
});

describe('release', () => {
  it.each([['a hold', false], ['a confirmed order', true]])('gives back %s, once', async (_label, confirmed) => {
    await h.live(percentOff('TEN', '10'), { usesPerCustomer: 1, totalUses: 5, budget: { USD: 5000 } });
    await hold('c1', '90.00', by('ann'));
    if (confirmed) {
      await confirm('c1');
    }
    const results = await Promise.all(range(10).map(() => release('c1')));
    expect(results.every(({ status, body }) => status === 200 && body.status === 'RELEASED')).toBe(true);
    expect(await left()).toEqual({ usesLeft: 5, budgetLeft: { USD: 5000 } });
    expect(await used('ann')).toBe(0);
    expect((await hold('c2', '90.00', by('ann'))).status).toBe(200);
  });

  it('gives nothing back twice after expiry, and stops a late confirm', async () => {
    await h.live(percentOff('TEN', '10'), { totalUses: 5 });
    await hold('c1', '90.00');
    wait(HOLD_MINUTES);
    await expire();
    expect((await release('c1')).body.status).toBe('RELEASED');
    expect(await left()).toMatchObject({ usesLeft: 5 });
    expect(code(await confirm('c1'))).toBe('CHECKOUT_RELEASED');
  });

  it('refuses an unknown checkout and a replaced hold', async () => {
    expect(code(await release('nope'))).toBe('CHECKOUT_NOT_FOUND');
    await hold('c1', '100.00');
    await hold('c1', '100.00', by('ann'));
    expect(code(await release('c1', 1))).toBe('HOLD_CHANGED');
  });

  it('lets the checkout be held again', async () => {
    await h.live(percentOff('TEN', '10'), { totalUses: 1 });
    await hold('c1', '90.00');
    await release('c1');
    expect((await hold('c1', '90.00')).body).toMatchObject({ status: 'HELD', revision: 3 });
    expect(await left()).toMatchObject({ usesLeft: 0 });
  });
});

describe('expiry', () => {
  // The job covers all stores, so it also meets the holds of other tests. Only this store is checked
  it('gives back holds that ran out, and leaves the others', async () => {
    await h.live(percentOff('TEN', '10'), { totalUses: 5 });
    await hold('old', '90.00');
    wait(10);
    await hold('new', '90.00');
    wait(4.99);
    await expire();
    expect(await left()).toMatchObject({ usesLeft: 3 });
    wait(0.01);
    await expire();
    await expire();
    expect(await left()).toMatchObject({ usesLeft: 4 });
    expect((await history('old')).map(({ status, by }) => [status, by])).toEqual([
      ['HELD', 'brenda'], ['EXPIRED', 'expiry'],
    ]);
    expect(await history('new')).toHaveLength(1);
  });

  it('works through more holds than one batch', async () => {
    await h.live(percentOff('TEN', '10'), { totalUses: 25 });
    await Promise.all(range(25).map((i) => hold(`c${i}`, '90.00')));
    expect(await left()).toMatchObject({ usesLeft: 0 });
    wait(HOLD_MINUTES);
    expect((await expire()).failures).toEqual([]);
    expect(await left()).toMatchObject({ usesLeft: 25 });
  });
});

describe('changed limits', () => {
  it('gives back to a budget that was lowered below what is held', async () => {
    await h.live(percentOff('TEN', '10'), { totalUses: 5, budget: { USD: 5000 } });
    await hold('c1', '90.00');
    await relimit({ totalUses: 5, budget: { USD: 200 } });
    expect(await left()).toMatchObject({ budgetLeft: { USD: -800 } });
    expect((await release('c1')).status).toBe(200);
    expect(await left()).toEqual({ usesLeft: 5, budgetLeft: { USD: 200 } });
  });

  it('stays right when a limit is dropped and returns while a use is held', async () => {
    await h.live(percentOff('TEN', '10'), { totalUses: 5 });
    await hold('c1', '90.00');
    await relimit();
    await hold('uncounted', '90.00');
    await relimit({ totalUses: 5 });
    await release('uncounted');
    expect(await left()).toMatchObject({ usesLeft: 4 });
    await release('c1');
    expect(await left()).toMatchObject({ usesLeft: 5 });
  });
});

describe('many checkouts at once', () => {
  const accepted = (results: { status: number }[]) => results.filter(({ status }) => status === 200).length;

  it('lets one customer use an offer once', async () => {
    await h.live(percentOff('TEN', '10'), { usesPerCustomer: 1 });
    const results = await Promise.all(range(200).map((i) => hold(`c${i}`, '90.00', by('ann'))));
    expect(accepted(results)).toBe(1);
    expect(new Set(results.filter(({ status }) => status !== 200).map(code))).toEqual(new Set(['PRICE_CHANGED']));
    expect(await used('ann')).toBe(1);
  });

  it('never goes past the total uses or the budget', async () => {
    await h.live(percentOff('TEN', '10'), { totalUses: 30 });
    expect(accepted(await Promise.all(range(100).map((i) => hold(`t${i}`, '90.00'))))).toBe(30);
    await h.post('rules/TEN/pause');
    await h.live(percentOff('SEVEN', '7'), { budget: { USD: 10_000 } });
    expect(accepted(await Promise.all(range(60).map((i) => hold(`b${i}`, '93.00'))))).toBe(14);
    expect(await left('SEVEN')).toEqual({ budgetLeft: { USD: 200 } });
  });

  it('lets one side win when confirm, release, and expiry meet, and counts match', async () => {
    await h.live(percentOff('TEN', '10'), { totalUses: 100, budget: { USD: 100_000 } });
    const ids = range(40).map((i) => `c${i}`);
    await Promise.all(ids.map((id) => hold(id, '90.00')));
    wait(HOLD_MINUTES);
    await Promise.all([
      expire(), expire(),
      ...ids.map((id) => confirm(id)),
      ...ids.filter((_, i) => i % 2 === 0).map((id) => release(id)),
    ]);
    const states = await Promise.all(
      ids.map(async (id) =>
        (await db.send(new GetCommand({ TableName: tables.usage, Key: keys.checkout(h.storeId, id) }))).Item!,
      ),
    );
    const taken = states.filter(({ status }) => status === 'CONFIRMED').length;
    expect(states.filter(({ status }, i) => status === 'RELEASED' && i % 2 === 0)).toHaveLength(20);
    expect(taken).toBe(20);
    expect(await left()).toEqual({ usesLeft: 100 - taken, budgetLeft: { USD: 100_000 - taken * 1000 } });
    for (const [i, id] of ids.entries()) {
      const rows = await history(id);
      expect(rows.at(-1)).toMatchObject({ status: states[i]!['status'], takes: i % 2 === 0 ? [] : [{ ruleId: 'TEN' }] });
      expect(rows).toHaveLength(states[i]!['version']);
    }
  });
});

describe('stores', () => {
  it('cannot reach each other’s checkouts', async () => {
    await hold('c1', '100.00');
    const other = await startApp({ now: () => now });
    expect((await other.post('checkouts/c1/confirm', { revision: 1 })).status).toBe(404);
    expect((await other.post('checkouts/c1/release', { revision: 1 })).status).toBe(404);
    expect((await other.put('checkouts/c1/hold', cart(priced('100.00')))).body.revision).toBe(1);
  });
});

describe('transaction conflicts', () => {
  // DynamoDB Local never reports these, so transactions fail here before they are sent
  const holdWith = async (failures: number, Code: string) => {
    let calls = 0;
    const flaky = new DynamoDBClient(connection);
    flaky.middlewareStack.add(
      (next) => async (args) => {
        if ('TransactItems' in args.input) {
          calls += 1;
          if (calls <= failures) {
            throw new TransactionCanceledException({ message: 'cancelled', $metadata: {}, CancellationReasons: [{ Code }] });
          }
        }
        return next(args);
      },
      { step: 'initialize' },
    );
    const app = await buildApp({ client: flaky, tables, identify: () => ({ storeId: h.storeId, actor: 'a', permissions: ['redeem'] }), now: () => now });
    const res = await app.inject({ method: 'PUT', url: '/v1/checkouts/c1/hold', payload: cart(priced('90.00')) });
    return { status: res.statusCode, body: res.json(), calls };
  };

  it('tries again', async () => {
    await h.live(percentOff('TEN', '10'), { totalUses: 5 });
    expect(await holdWith(3, 'TransactionConflict')).toMatchObject({ status: 200, calls: 4 });
    expect(await left()).toMatchObject({ usesLeft: 4 });
  });

  it('gives up with a 503 and takes nothing', async () => {
    await h.live(percentOff('TEN', '10'), { totalUses: 5 });
    const result = await holdWith(100, 'TransactionConflict');
    expect(result).toMatchObject({ status: 503, calls: 8 });
    expect(code(result)).toBe('BUSY');
    expect(await left()).toMatchObject({ usesLeft: 5 });
  });

  it('does not repeat other failures', async () => {
    await h.live(percentOff('TEN', '10'), { totalUses: 5 });
    expect(await holdWith(100, 'ValidationError')).toMatchObject({ status: 500, calls: 1 });
  });
});
