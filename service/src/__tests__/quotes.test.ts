import { beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { cart, client, NOW, percentOff, startApp, tables, usd, type Harness } from './helpers.js';

let h: Harness;
beforeEach(async () => {
  h = await startApp();
});

const quote = async (extra: object = {}) => (await h.post('quotes', cart(extra))).body;
const reasons = ({ unavailable }: any) => unavailable.map(({ ruleId, reason }: any) => [ruleId, reason]);

describe('quotes', () => {
  it('prices a cart with the live rules', async () => {
    await h.live(percentOff('TEN', '10'));
    const body = await quote();
    expect(body).toMatchObject({
      asOf: NOW,
      grandTotal: usd('90.00'),
      ruleDiscounts: [{ ruleId: 'TEN', discount: usd('10.00') }],
      unavailable: [],
    });
    expect(body).not.toHaveProperty('auditTrail');
  });

  it('prices a cart by best deal, however many live offers overlap', async () => {
    await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        h.live({
          id: `B${i}`, name: 'Buy one, get one', priority: i, stackable: true,
          effect: { type: 'BOGO_ANY', buyQuantity: 1, getQuantity: 1, maxPerOrder: 1 },
        } as { id: string }),
      ),
    );
    const items = [{ sku: 'A', quantity: 4, unitPrice: usd('20.00') }];
    expect((await quote({ selection: 'BEST_DEAL', items })).grandTotal).toEqual(usd('40.00'));
  });

  it('prices a paid item and a gift of the same SKU on two lines', async () => {
    await h.live(percentOff('TEN', '10'));
    const paid = { lineId: '1', sku: 'TOTE', quantity: 1, unitPrice: usd('25.00') };
    const gift = { ...paid, lineId: '2', unitPrice: usd('0.00') };
    const body = await quote({ items: [paid, gift] });
    expect(body.grandTotal).toEqual(usd('22.50'));
    expect(body.lineItems.map(({ lineId }: any) => lineId)).toEqual(['1', '2']);
    expect((await h.post('quotes', cart({ items: [paid, paid] }))).status).toBe(422);
  });

  it('works for a store without rules', async () => {
    expect((await quote()).grandTotal).toEqual(usd('100.00'));
  });

  it('counts nothing', async () => {
    await h.live(percentOff('TEN', '10'), { totalUses: 1, budget: { USD: 1000 } });
    await quote();
    expect((await quote()).grandTotal).toEqual(usd('90.00'));
    expect((await h.get('rules/TEN')).body.left).toEqual({ usesLeft: 1, budgetLeft: { USD: 1000 } });
  });

  it.each<[string, object]>([
    ['a misspelled field', { code: ['TEN'] }],
    ['a time chosen by the caller', { asOf: NOW }],
    ['rules sent by the caller', { rules: [] }],
    ['personal details', { customer: { id: 'c1', email: 'a@example.com' } }],
  ])('returns 400 for %s', async (_label, extra) => {
    expect((await h.post('quotes', cart(extra))).status).toBe(400);
  });

  it('uses the server clock for the active window', async () => {
    let now = new Date('2026-06-30T23:59:59Z');
    h = await startApp({ now: () => now });
    await h.live(percentOff('JUNE', '10', { endsAt: '2026-06-30T23:59:59.500Z' }));
    expect((await quote()).grandTotal.amount).toBe('90.00');
    now = new Date('2026-07-01T00:00:00Z');
    expect((await quote()).grandTotal.amount).toBe('100.00');
  });

  it('tells of a rejected coupon only when its code was entered, and of no hidden offers', async () => {
    await h.live(percentOff('VIP', '10', { code: 'Vip10', minSubtotal: usd('500.00') }));
    await h.live(percentOff('SOON', '10', { startsAt: '2027-01-01T00:00:00Z' }));
    await h.live(percentOff('BIG', '10', { minSubtotal: usd('200.00') }));
    const rejected = async (extra?: object) =>
      (await quote(extra)).rejectedPromos.map(({ ruleId }: { ruleId: string }) => ruleId).sort();
    expect(await rejected()).toEqual(['BIG']);
    expect(await rejected({ codes: [' vip10 '] })).toEqual(['BIG', 'VIP']);
  });
});

describe('limits in quotes', () => {
  it('drops a rule the customer has used up, and only for them', async () => {
    await h.live(percentOff('ONCE', '10'), { usesPerCustomer: 1 });
    await h.setCustomerUses('c1', 'ONCE', 1);
    const used = await quote({ customer: { id: 'c1' } });
    expect(used.grandTotal.amount).toBe('100.00');
    expect(used.unavailable).toEqual([{ ruleId: 'ONCE', name: '10% off', reason: 'CUSTOMER_LIMIT_REACHED' }]);
    expect((await quote({ customer: { id: 'c2' } })).grandTotal.amount).toBe('90.00');
  });

  it('asks a guest to sign in for a per-customer offer', async () => {
    await h.live(percentOff('ONCE', '10'), { usesPerCustomer: 1 });
    const body = await quote();
    expect(body.grandTotal.amount).toBe('100.00');
    expect(reasons(body)).toEqual([['ONCE', 'CUSTOMER_REQUIRED']]);
  });

  it('drops a rule without uses left', async () => {
    await h.live(percentOff('FEW', '10'), { totalUses: 2 });
    await h.take('FEW', { uses: 1 });
    expect((await quote()).grandTotal.amount).toBe('90.00');
    await h.take('FEW', { uses: 1 });
    expect(reasons(await quote())).toEqual([['FEW', 'USAGE_LIMIT_REACHED']]);
  });

  it('spends a budget to the last cent, and never past it', async () => {
    await h.live(percentOff('TEN', '10'), { budget: { USD: 1000 } });
    expect((await quote()).grandTotal.amount).toBe('90.00');
    const dearer = await quote({ items: [{ sku: 'A', quantity: 1, unitPrice: usd('100.10') }] });
    expect(dearer.grandTotal.amount).toBe('100.10');
    expect(reasons(dearer)).toEqual([['TEN', 'BUDGET_EXHAUSTED']]);
  });

  it('charges a gift at its stated value', async () => {
    const effect = { type: 'FREE_GIFT', sku: 'TOTE', quantity: 2, value: usd('12.50') };
    await h.live(percentOff('GIFT', '0', { effect }), { budget: { USD: 2500 } });
    expect((await quote()).earnedGifts).toHaveLength(1);
    await h.take('GIFT', { cents: 1 });
    const body = await quote();
    expect(body.earnedGifts).toEqual([]);
    expect(reasons(body)).toEqual([['GIFT', 'BUDGET_EXHAUSTED']]);
  });

  it('does not apply a rule in a currency without a budget', async () => {
    await h.live(percentOff('TEN', '10'), { budget: { USD: 1000 } });
    const eur = (amount: string) => ({ amount, currency: 'EUR' });
    const body = await quote({
      currency: 'EUR', shippingCost: eur('0.00'), items: [{ sku: 'A', quantity: 1, unitPrice: eur('10.00') }],
    });
    expect(body.grandTotal.amount).toBe('10.00');
    expect(reasons(body)).toEqual([['TEN', 'CURRENCY_NOT_BUDGETED']]);
  });

  it.each(['PRIORITY', 'BEST_DEAL'])('falls back to the next rule in the group with %s', async (selection) => {
    const group = { exclusivityGroup: 'G' };
    await h.live(percentOff('A30', '30', { ...group, priority: 1 }), { totalUses: 1 });
    await h.live(percentOff('B20', '20', { ...group, priority: 2 }), { usesPerCustomer: 1 });
    await h.live(percentOff('C10', '10', { ...group, priority: 3 }));
    await h.take('A30', { uses: 1 });
    const body = await quote({ selection });
    expect(body.appliedRuleIds).toEqual(['C10']);
    expect(reasons(body)).toEqual([['A30', 'USAGE_LIMIT_REACHED'], ['B20', 'CUSTOMER_REQUIRED']]);
  });

  it('checks a budget again when dropping another rule raises the discount', async () => {
    await h.live(percentOff('HALF', '50', { priority: 1 }), { totalUses: 1 });
    // $5.00 after the half off, but $10.00 without it
    await h.live(percentOff('TEN', '10', { priority: 2 }), { budget: { USD: 700 } });
    expect((await quote()).grandTotal.amount).toBe('45.00');
    await h.take('HALF', { uses: 1 });
    const body = await quote();
    expect(body.grandTotal.amount).toBe('100.00');
    expect(reasons(body)).toEqual([['HALF', 'USAGE_LIMIT_REACHED'], ['TEN', 'BUDGET_EXHAUSTED']]);
  });

  it('does not mention a used-up rule that this cart would not have earned', async () => {
    await h.live(percentOff('BIG', '10', { minSubtotal: usd('500.00') }), { totalUses: 1 });
    await h.take('BIG', { uses: 1 });
    expect((await quote()).unavailable).toEqual([]);
  });
});

it('identifies the caller before it looks at the request', async () => {
  const app = await buildApp({
    client,
    tables,
    identify: () => {
      throw Object.assign(new Error('Sign in first'), { statusCode: 401 });
    },
  });
  const res = await app.inject({ method: 'POST', url: '/v1/quotes', payload: { nonsense: true } });
  expect(res.statusCode).toBe(401);
  expect(res.headers['content-type']).toContain('application/problem+json');
});
