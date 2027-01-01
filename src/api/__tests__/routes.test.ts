import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import { buildServer } from '../server.js';
import { PROBLEM_CONTENT_TYPE } from '../problem.js';

describe('Fastify REST API routes', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildServer({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /health returns 200 ok status', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/health',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      status: 'ok',
      service: 'promo-stack-engine',
      version: '1.0.0',
    });
  });

  it('serves Swagger UI at /docs and OpenAPI 3.1 JSON with Zod-derived schemas at /docs/json', async () => {
    const docsRes = await app.inject({
      method: 'GET',
      url: '/docs',
    });
    expect([200, 302]).toContain(docsRes.statusCode);

    const uiUrl =
      docsRes.statusCode === 302 && typeof docsRes.headers.location === 'string'
        ? docsRes.headers.location.startsWith('/')
          ? docsRes.headers.location
          : `/docs/${docsRes.headers.location.replace(/^\.\//, '')}`
        : '/docs/';
    const uiRes = await app.inject({
      method: 'GET',
      url: uiUrl,
    });
    expect([200, 302]).toContain(uiRes.statusCode);

    const specRes = await app.inject({
      method: 'GET',
      url: '/docs/json',
    });
    expect(specRes.statusCode).toBe(200);
    const spec = specRes.json() as {
      openapi: string;
      info: { title: string };
      paths: Record<
        string,
        {
          post?: {
            requestBody?: { content?: { 'application/json'?: { schema?: { properties?: Record<string, unknown> } } } };
            responses?: Record<string, unknown>;
          };
        }
      >;
    };
    expect(spec.openapi).toBe('3.1.0');
    expect(spec.info.title).toBe('Promo Stack Engine API');
    expect(spec.paths).toHaveProperty('/health');
    expect(spec.paths).toHaveProperty('/v1/promotions/evaluate');
    expect(spec.paths).toHaveProperty('/v1/promotions/diff');

    const evalOp = spec.paths['/v1/promotions/evaluate']?.post;
    expect(evalOp?.requestBody?.content?.['application/json']?.schema?.properties).toMatchObject({
      market: expect.any(Object),
      currency: expect.any(Object),
      asOf: expect.any(Object),
      items: expect.any(Object),
      shippingCost: expect.any(Object),
      rules: expect.any(Object),
    });
    expect(evalOp?.responses).toHaveProperty('200');
    expect(evalOp?.responses).toHaveProperty('400');
    expect(evalOp?.responses).toHaveProperty('422');
  });

  it('POST /v1/promotions/evaluate returns deterministic PromoEvaluationResult', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/promotions/evaluate',
      payload: {
        market: 'US',
        currency: 'USD',
        asOf: '2026-06-15T12:00:00.000Z',
        shippingCost: { amount: '12.00', currency: 'USD' },
        items: [
          { sku: 'ITEM-1', quantity: 2, unitPrice: { amount: '25.00', currency: 'USD' } },
        ],
        rules: [
          {
            id: 'SAVE15',
            name: '15% off order',
            priority: 10,
            stackable: true,
            effect: { type: 'PERCENT_OFF_ORDER', percent: '15' },
          },
          {
            id: 'FREESHIP',
            name: 'Free shipping',
            priority: 20,
            stackable: true,
            effect: { type: 'FREE_SHIPPING' },
          },
        ],
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      evaluationId: string;
      originalSubtotal: { amount: string };
      totalItemDiscount: { amount: string };
      shippingDiscount: { amount: string };
      grandTotal: { amount: string };
      appliedRuleIds: string[];
    };
    expect(body.evaluationId).toMatch(/^[a-f0-9]{64}$/);
    expect(body.originalSubtotal.amount).toBe('50.00');
    expect(body.totalItemDiscount.amount).toBe('7.50');
    expect(body.shippingDiscount.amount).toBe('12.00');
    expect(body.grandTotal.amount).toBe('42.50');
    expect(body.appliedRuleIds).toEqual(['SAVE15', 'FREESHIP']);
  });

  it('passes submitted coupon codes to evaluate and diff', async () => {
    const rule = {
      id: 'VIP',
      code: 'VIP50',
      name: '50% off with code',
      priority: 1,
      stackable: true,
      effect: { type: 'PERCENT_OFF_ORDER', percent: '50' },
    };
    const cart = {
      market: 'US',
      currency: 'USD',
      asOf: '2026-06-15T12:00:00.000Z',
      shippingCost: { amount: '0.00', currency: 'USD' },
      items: [{ sku: 'ITEM-1', quantity: 1, unitPrice: { amount: '100.00', currency: 'USD' } }],
    };
    const post = async (url: string, payload: object) => {
      const res = await app.inject({ method: 'POST', url, payload });
      expect(res.statusCode).toBe(200);
      return res.json();
    };

    const without = await post('/v1/promotions/evaluate', { ...cart, rules: [rule] });
    expect(without.grandTotal.amount).toBe('100.00');
    expect(without.rejectedPromos[0].reason).toBe('CODE_NOT_PROVIDED');

    const withCode = await post('/v1/promotions/evaluate', { ...cart, codes: ['VIP50'], rules: [rule] });
    expect(withCode.grandTotal.amount).toBe('50.00');

    const compared = await post('/v1/promotions/diff', {
      ...cart, codes: ['VIP50'], legacyRules: [], candidateRules: [rule],
    });
    expect(compared.addedRuleIds).toEqual(['VIP']);
  });

  it('accepts a selection mode on evaluate and diff, and rejects an unknown one', async () => {
    const rule = (id: string, priority: number, percent: string) => ({
      id, name: id, priority, stackable: true, exclusivityGroup: 'G',
      effect: { type: 'PERCENT_OFF_ORDER', percent },
    });
    const rules = [rule('FIVE', 1, '5'), rule('FORTY', 2, '40')];
    const cart = {
      market: 'US',
      currency: 'USD',
      asOf: '2026-06-15T12:00:00.000Z',
      shippingCost: { amount: '0.00', currency: 'USD' },
      items: [{ sku: 'ITEM-1', quantity: 1, unitPrice: { amount: '100.00', currency: 'USD' } }],
    };
    const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload });

    const best = await post('/v1/promotions/evaluate', { ...cart, selection: 'BEST_DEAL', rules });
    expect(best.statusCode).toBe(200);
    expect(best.json().grandTotal.amount).toBe('60.00');

    const compared = await post('/v1/promotions/diff', {
      ...cart, selection: 'BEST_DEAL', legacyRules: [rules[0]], candidateRules: rules,
    });
    expect(compared.json().addedRuleIds).toEqual(['FORTY']);

    const unknown = await post('/v1/promotions/evaluate', { ...cart, selection: 'CHEAPEST', rules });
    expect(unknown.statusCode).toBe(400);
  });

  describe('item targeting', () => {
    const payloadWith = (scope: object) => ({
      market: 'US',
      currency: 'USD',
      asOf: '2026-06-15T12:00:00.000Z',
      shippingCost: { amount: '0.00', currency: 'USD' },
      items: [
        { sku: 'BOOT', quantity: 1, unitPrice: { amount: '100.00', currency: 'USD' }, category: 'shoes' },
        { sku: 'GIFT', quantity: 1, unitPrice: { amount: '50.00', currency: 'USD' }, tags: ['no-promo'] },
      ],
      rules: [
        {
          id: 'HALF',
          name: 'half off',
          priority: 1,
          stackable: true,
          effect: { type: 'PERCENT_OFF_ORDER', percent: '50' },
          ...scope,
        },
      ],
    });
    const evaluate = (scope: object) =>
      app.inject({ method: 'POST', url: '/v1/promotions/evaluate', payload: payloadWith(scope) });

    it.each([
      ['appliesTo', { appliesTo: { categories: ['shoes'] } }],
      ['excludes', { excludes: { tags: ['no-promo'] } }],
    ])('honors %s', async (_label, scope) => {
      const res = await evaluate(scope);
      expect(res.statusCode).toBe(200);
      expect(res.json().totalItemDiscount.amount).toBe('50.00');
    });

    it.each([
      ['an empty selector', { appliesTo: {} }],
      ['an empty list', { excludes: { tags: [] } }],
      ['a misspelled selector field', { appliesTo: { tags: ['x'], category: ['shoes'] } }],
    ])('returns 400 for %s', async (_label, scope) => {
      expect((await evaluate(scope)).statusCode).toBe(400);
    });
  });

  describe('discount types', () => {
    const usd = (amount: string) => ({ amount, currency: 'USD' });
    const evaluate = (effect: object, quantity = 10) =>
      app.inject({
        method: 'POST',
        url: '/v1/promotions/evaluate',
        payload: {
          market: 'US',
          currency: 'USD',
          asOf: '2026-06-15T12:00:00.000Z',
          shippingCost: usd('0.00'),
          items: [{ sku: 'A', quantity, unitPrice: usd('10.00') }],
          rules: [{ id: 'RULE', name: 'rule', priority: 1, stackable: true, effect }],
        },
      });

    it.each([
      ['spend tiers', { type: 'TIERED_SPEND', tiers: [{ minSubtotal: usd('50.00'), percent: '10' }] }, '90.00'],
      ['percentage price breaks', { type: 'TIERED_QUANTITY', tiers: [{ minQuantity: 10, percent: '25' }] }, '75.00'],
      ['unit price breaks', { type: 'TIERED_QUANTITY', tiers: [{ minQuantity: 10, unitPrice: usd('8.00') }] }, '80.00'],
      ['a fixed amount off a SKU', { type: 'FIXED_OFF_SKU', targetSkus: ['A'], amount: usd('5.00') }, '50.00'],
      ['a capped amount off a SKU', {
        type: 'FIXED_OFF_SKU', targetSkus: ['A'], amount: usd('5.00'), maxDiscount: usd('5.00'),
      }, '95.00'],
      ['a bundle price', { type: 'BUNDLE', items: [{ sku: 'A', quantity: 3 }], price: usd('25.00') }, '85.00'],
      ['a capped price for any items', { type: 'BUNDLE_ANY', quantity: 3, price: usd('25.00'), maxPerOrder: 2 }, '90.00'],
      ['a capped BOGO', {
        type: 'BOGO', buySku: 'A', buyQuantity: 1, getSku: 'A', getQuantity: 1, maxPerOrder: 2,
      }, '80.00'],
      ['a capped category BOGO', { type: 'BOGO_ANY', buyQuantity: 2, getQuantity: 1, maxPerOrder: 2 }, '80.00'],
    ])('applies %s', async (_label, effect, total) => {
      const res = await evaluate(effect);
      expect(res.statusCode).toBe(200);
      expect(res.json().grandTotal.amount).toBe(total);
    });

    it('returns TIER_NOT_REACHED below the first tier', async () => {
      const res = await evaluate({ type: 'TIERED_QUANTITY', tiers: [{ minQuantity: 10, percent: '25' }] }, 9);
      expect(res.statusCode).toBe(200);
      expect(res.json().rejectedPromos[0].reason).toBe('TIER_NOT_REACHED');
    });

    it.each([
      ['no tiers', { type: 'TIERED_SPEND', tiers: [] }],
      ['a tier with both a percentage and a price', {
        type: 'TIERED_QUANTITY', tiers: [{ minQuantity: 1, percent: '10', unitPrice: usd('8.00') }],
      }],
      ['a misspelled tier field', {
        type: 'TIERED_SPEND', tiers: [{ minSubtotal: usd('1.00'), percent: '10', maxDiscout: usd('5.00') }],
      }],
      ['a fixed discount with no target SKUs', { type: 'FIXED_OFF_SKU', targetSkus: [], amount: usd('5.00') }],
      ['a bundle with no items', { type: 'BUNDLE', items: [], price: usd('5.00') }],
      ['a misspelled bundle cap', { type: 'BUNDLE_ANY', quantity: 3, price: usd('25.00'), maxPerOrdr: 2 }],
      ['a misspelled BOGO cap', { type: 'BOGO_ANY', buyQuantity: 2, getQuantity: 1, maxPerOrdr: 2 }],
      ['a zero BOGO cap', {
        type: 'BOGO', buySku: 'A', buyQuantity: 1, getSku: 'A', getQuantity: 1, maxPerOrder: 0,
      }],
      ['a misspelled bundle item field', {
        type: 'BUNDLE', items: [{ sku: 'A', quantity: 1, qty: 3 }], price: usd('5.00'),
      }],
    ])('returns 400 for %s', async (_label, effect) => {
      expect((await evaluate(effect)).statusCode).toBe(400);
    });
  });

  describe('shipping discounts', () => {
    const usd = (amount: string) => ({ amount, currency: 'USD' });
    const evaluate = (effect: object) =>
      app.inject({
        method: 'POST',
        url: '/v1/promotions/evaluate',
        payload: {
          market: 'US',
          currency: 'USD',
          asOf: '2026-06-15T12:00:00.000Z',
          shippingCost: usd('12.00'),
          items: [{ sku: 'A', quantity: 1, unitPrice: usd('10.00') }],
          rules: [{ id: 'SHIP', name: 'ship', priority: 1, stackable: true, effect }],
        },
      });

    it.each([
      ['an amount', { type: 'FIXED_OFF_SHIPPING', amount: usd('5.00') }, '7.00'],
      ['a percentage', { type: 'PERCENT_OFF_SHIPPING', percent: '50' }, '6.00'],
      ['a capped percentage', { type: 'PERCENT_OFF_SHIPPING', percent: '50', maxDiscount: usd('4.00') }, '8.00'],
    ])('takes %s off shipping', async (_label, effect, finalShipping) => {
      const res = await evaluate(effect);
      expect(res.statusCode).toBe(200);
      expect(res.json().finalShipping.amount).toBe(finalShipping);
    });

    it.each([
      ['a missing amount', { type: 'FIXED_OFF_SHIPPING' }],
      ['a misspelled cap', { type: 'PERCENT_OFF_SHIPPING', percent: '50', maxDiscout: usd('4.00') }],
      ['a cap on a fixed amount', { type: 'FIXED_OFF_SHIPPING', amount: usd('5.00'), maxDiscount: usd('4.00') }],
    ])('returns 400 for %s', async (_label, effect) => {
      const res = await evaluate(effect);
      expect(res.statusCode).toBe(400);
      // The effect type itself must be known, so the error is about the field
      expect(JSON.stringify(res.json().errors)).not.toContain('invalid_union');
    });
  });

  describe('free gifts', () => {
    const usd = (amount: string) => ({ amount, currency: 'USD' });
    const cart = {
      market: 'US',
      currency: 'USD',
      asOf: '2026-06-15T12:00:00.000Z',
      shippingCost: usd('0.00'),
      items: [{ sku: 'A', quantity: 1, unitPrice: usd('80.00') }],
    };
    const rule = (effect: object) => ({
      id: 'GIFT', name: 'gift', priority: 1, stackable: true, minSubtotal: usd('75.00'), effect,
    });
    const tote = { type: 'FREE_GIFT', sku: 'TOTE', quantity: 1, value: usd('25.00') };
    const post = (path: string, payload: object) =>
      app.inject({ method: 'POST', url: `/v1/promotions/${path}`, payload: { ...cart, ...payload } });

    it('returns earned gifts from evaluate', async () => {
      const res = await post('evaluate', { rules: [rule(tote)] });
      expect(res.statusCode).toBe(200);
      expect(res.json().earnedGifts).toEqual([{ ruleId: 'GIFT', sku: 'TOTE', quantity: 1 }]);
      expect(res.json().ruleDiscounts).toEqual([
        { ruleId: 'GIFT', discount: usd('0.00'), giftValue: usd('25.00') },
      ]);
    });

    it('returns gift changes from diff', async () => {
      const res = await post('diff', { legacyRules: [], candidateRules: [rule(tote)] });
      expect(res.statusCode).toBe(200);
      expect(res.json().giftDeltas).toEqual([{ sku: 'TOTE', legacyQuantity: 0, candidateQuantity: 1 }]);
    });

    it.each([
      ['a missing SKU', { type: 'FREE_GIFT', quantity: 1 }],
      ['a zero quantity', { ...tote, quantity: 0 }],
      ['a misspelled value', { type: 'FREE_GIFT', sku: 'TOTE', quantity: 1, valeu: usd('25.00') }],
    ])('returns 400 for %s', async (_label, effect) => {
      const res = await post('evaluate', { rules: [rule(effect)] });
      expect(res.statusCode).toBe(400);
      expect(JSON.stringify(res.json().errors)).not.toContain('invalid_union');
    });
  });

  describe('customer conditions', () => {
    const usd = (amount: string) => ({ amount, currency: 'USD' });
    const base = {
      market: 'US',
      currency: 'USD',
      asOf: '2026-06-15T12:00:00.000Z',
      shippingCost: usd('0.00'),
      items: [{ sku: 'A', quantity: 1, unitPrice: usd('100.00') }],
    };
    const rule = (customerConditions: unknown) => ({
      id: 'GOLD-15',
      name: 'Gold members get 15% off',
      priority: 1,
      stackable: true,
      customerConditions,
      effect: { type: 'PERCENT_OFF_ORDER', percent: '15' },
    });
    const evaluate = (customer: unknown, customerConditions: unknown = { loyaltyTiers: ['gold'] }) =>
      app.inject({
        method: 'POST',
        url: '/v1/promotions/evaluate',
        payload: { ...base, customer, rules: [rule(customerConditions)] },
      });

    it('gives the discount only to a customer who meets them', async () => {
      const gold = await evaluate({ isFirstOrder: false, segments: ['vip'], loyaltyTier: 'gold' });
      expect(gold.statusCode).toBe(200);
      expect(gold.json().grandTotal.amount).toBe('85.00');

      const silver = await evaluate({ loyaltyTier: 'silver' });
      expect(silver.statusCode).toBe(200);
      expect(silver.json().grandTotal.amount).toBe('100.00');
      expect(silver.json().rejectedPromos[0].reason).toBe('CUSTOMER_NOT_ELIGIBLE');
    });

    it('passes the customer to diff', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/promotions/diff',
        payload: {
          ...base,
          customer: { loyaltyTier: 'gold' },
          legacyRules: [],
          candidateRules: [rule({ loyaltyTiers: ['gold'] })],
        },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().addedRuleIds).toEqual(['GOLD-15']);
    });

    it.each([
      ['a misspelled condition', { loyaltyTier: 'gold' }, { loyaltyTier: ['gold'] }],
      ['a rule with no conditions', { loyaltyTier: 'gold' }, {}],
      ['an empty condition list', { loyaltyTier: 'gold' }, { segments: [] }],
      ['firstOrderOnly set to false', { isFirstOrder: true }, { firstOrderOnly: false }],
      ['an unknown customer detail', { loyaltyTier: 'gold', email: 'a@example.com' }, { loyaltyTiers: ['gold'] }],
    ])('returns 400 for %s', async (_label, customer, conditions) => {
      expect((await evaluate(customer, conditions)).statusCode).toBe(400);
    });
  });

  it('POST /v1/promotions/diff returns shadow-validation diff result', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/promotions/diff',
      payload: {
        market: 'US',
        currency: 'USD',
        asOf: '2026-06-15T12:00:00.000Z',
        shippingCost: { amount: '5.00', currency: 'USD' },
        items: [
          { sku: 'ITEM-1', quantity: 1, unitPrice: { amount: '100.00', currency: 'USD' } },
        ],
        legacyRules: [
          {
            id: 'OLD-10',
            name: '$10 off',
            priority: 1,
            stackable: true,
            effect: { type: 'FIXED_OFF_ORDER', amount: { amount: '10.00', currency: 'USD' } },
          },
        ],
        candidateRules: [
          {
            id: 'NEW-15',
            name: '$15 off',
            priority: 1,
            stackable: true,
            effect: { type: 'FIXED_OFF_ORDER', amount: { amount: '15.00', currency: 'USD' } },
          },
        ],
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      isMatch: boolean;
      grandTotalDelta: { amount: string };
      totalDiscountDelta: { amount: string };
      addedRuleIds: string[];
      removedRuleIds: string[];
    };
    expect(body.isMatch).toBe(false);
    expect(body.grandTotalDelta.amount).toBe('-5.00');
    expect(body.totalDiscountDelta.amount).toBe('5.00');
    expect(body.addedRuleIds).toEqual(['NEW-15']);
    expect(body.removedRuleIds).toEqual(['OLD-10']);
  });

  it('returns RFC 7807 application/problem+json 400 on schema validation error', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/promotions/evaluate',
      payload: {
        market: '',
        currency: 'INVALID',
        asOf: 'not-a-timestamp',
        shippingCost: { amount: '-5.00', currency: 'USD' },
        items: [],
        rules: [],
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.headers['content-type']).toContain(PROBLEM_CONTENT_TYPE);
    const body = res.json() as {
      type: string;
      title: string;
      status: number;
      detail: string;
      instance: string;
      errors?: Array<{ field: string; message: string }>;
    };
    expect(body.status).toBe(400);
    expect(body.title).toBe('Validation Error');
    expect(body.instance).toBe('/v1/promotions/evaluate');
    expect(Array.isArray(body.errors)).toBe(true);
    expect((body.errors ?? []).length).toBeGreaterThan(0);
  });

  it('returns RFC 7807 application/problem+json 400 on malformed JSON', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/promotions/evaluate',
      headers: { 'content-type': 'application/json' },
      payload: '{"market": "US", broken json',
    });

    expect(res.statusCode).toBe(400);
    expect(res.headers['content-type']).toContain(PROBLEM_CONTENT_TYPE);
    const body = res.json() as { status: number; title: string };
    expect(body.status).toBe(400);
    expect(body.title).toBe('Malformed JSON');
  });

  it('returns RFC 7807 application/problem+json 422 on domain validation error', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/promotions/evaluate',
      payload: {
        market: 'US',
        currency: 'USD',
        asOf: '2026-06-15T12:00:00.000Z',
        shippingCost: { amount: '5.00', currency: 'USD' },
        items: [
          { sku: 'DUP-1', quantity: 1, unitPrice: { amount: '10.00', currency: 'EUR' } },
        ],
        rules: [],
      },
    });

    expect(res.statusCode).toBe(422);
    expect(res.headers['content-type']).toContain(PROBLEM_CONTENT_TYPE);
    const body = res.json() as { status: number; title: string; detail: string };
    expect(body.status).toBe(422);
    expect(body.title).toBe('Unprocessable Entity');
    expect(body.detail).toContain('currency');
  });

  it('returns RFC 7807 application/problem+json 404 on unknown route', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/v1/does-not-exist',
    });

    expect(res.statusCode).toBe(404);
    expect(res.headers['content-type']).toContain(PROBLEM_CONTENT_TYPE);
    const body = res.json() as { status: number; title: string; instance: string };
    expect(body.status).toBe(404);
    expect(body.title).toBe('Not Found');
    expect(body.instance).toBe('/v1/does-not-exist');
  });

  describe('POST /v1/promotions/check', () => {
    const rule = (id: string, extra: object = {}) => ({
      id, name: id, priority: 10, stackable: true, effect: { type: 'PERCENT_OFF_ORDER', percent: '10' }, ...extra,
    });
    const check = (payload: object) => app.inject({ method: 'POST', url: '/v1/promotions/check', payload });

    it('returns the findings of a rule set', async () => {
      const res = await check({
        rules: [
          rule('A', { startsAt: '2026-07-01T00:00:00Z', endsAt: '2026-06-01T00:00:00Z' }),
          rule('B', { code: 'SAVE' }),
          rule('C', { code: 'save', markets: ['DE'], minSubtotal: { amount: '5.00', currency: 'USD' } }),
        ],
        marketCurrencies: { DE: 'EUR' },
      });
      expect(res.statusCode).toBe(200);
      const { findings } = res.json();
      expect(findings.map((f: { code: string; ruleId: string }) => [f.code, f.ruleId])).toEqual([
        ['INVERTED_SCHEDULE', 'A'],
        ['CURRENCY_MISMATCH', 'C'],
      ]);
      expect(findings[0]).toMatchObject({ severity: 'ERROR', relatedRuleIds: [] });
    });

    it('answers with no findings for a sound set', async () => {
      expect((await check({ rules: [rule('A')] })).json()).toEqual({ findings: [] });
    });

    it.each<[string, object, number]>([
      ['a misspelled option', { rules: [], marketCurrency: { DE: 'EUR' } }, 400],
      ['an unknown currency', { rules: [], marketCurrencies: { DE: 'DEM' } }, 400],
      ['more than 1000 rules', { rules: Array.from({ length: 1001 }, (_, i) => rule(`R${i}`)) }, 400],
      ['a duplicate rule id', { rules: [rule('A'), rule('A')] }, 422],
    ])('refuses %s', async (_label, payload, status) => {
      expect((await check(payload)).statusCode).toBe(status);
    });
  });

  it('disables /docs when buildApp({ enableDocs: false }) is used', async () => {
    const noDocsApp = await buildApp({ logger: false, enableDocs: false });
    await noDocsApp.ready();
    try {
      const healthRes = await noDocsApp.inject({ method: 'GET', url: '/health' });
      expect(healthRes.statusCode).toBe(200);

      const docsRes = await noDocsApp.inject({ method: 'GET', url: '/docs' });
      expect(docsRes.statusCode).toBe(404);
      expect(docsRes.headers['content-type']).toContain(PROBLEM_CONTENT_TYPE);

      const specRes = await noDocsApp.inject({ method: 'GET', url: '/docs/json' });
      expect(specRes.statusCode).toBe(404);
    } finally {
      await noDocsApp.close();
    }
  });
});
