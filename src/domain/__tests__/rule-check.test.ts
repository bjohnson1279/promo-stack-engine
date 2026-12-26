import { describe, expect, it } from 'vitest';
import { calculate } from '../engine.js';
import { checkRules } from '../rule-check.js';
import {
  DomainValidationError,
  type CurrencyCode,
  type PromoEffect,
  type PromoRule,
  type RuleCheckInput,
} from '../types.js';

const money = (amount: string, currency: CurrencyCode = 'USD') => ({ amount, currency });
const percent = (value: string): PromoEffect => ({ type: 'PERCENT_OFF_ORDER', percent: value });
const fixed = (amount: string, currency?: CurrencyCode): PromoEffect => ({
  type: 'FIXED_OFF_ORDER',
  amount: money(amount, currency),
});

/** Runs first and blocks every later rule, unless a test changes it. */
const first = (overrides: Partial<PromoRule> = {}): PromoRule => ({
  id: 'FIRST', name: 'First', priority: 10, stackable: false, effect: percent('10'), ...overrides,
});
const second = (overrides: Partial<PromoRule> = {}): PromoRule => ({
  id: 'SECOND', name: 'Second', priority: 20, stackable: true, effect: percent('20'), ...overrides,
});

const find = (code: string, rules: PromoRule[], options: Omit<RuleCheckInput, 'rules'> = {}) =>
  checkRules({ rules, ...options }).filter((finding) => finding.code === code);

it('finds nothing in a sound rule set', () => {
  expect(
    checkRules({
      rules: [
        first({ stackable: true, code: 'TEN', startsAt: '2026-01-01T00:00:00Z', endsAt: '2026-02-01T00:00:00Z' }),
        second({ code: 'TWENTY', markets: ['US'], minSubtotal: money('50.00') }),
      ],
      marketCurrencies: { US: 'USD' },
    }),
  ).toEqual([]);
});

it('refuses rules that the engine refuses', () => {
  expect(() => checkRules({ rules: [first(), first()] })).toThrow(DomainValidationError);
  expect(() => checkRules({ rules: [first({ effect: percent('101') })] })).toThrow('between 0 and 100');
});

it('gives the same findings in the same order for any input order', () => {
  const rules = [first({ code: 'X' }), second({ code: 'x' }), second({ id: 'THIRD', code: 'X' })];
  const findings = checkRules({ rules });
  expect(findings.length).toBeGreaterThan(2);
  expect(checkRules({ rules: [...rules].reverse() })).toEqual(findings);
});

describe('INVERTED_SCHEDULE', () => {
  it.each([
    ['after it ends', '2026-07-01T00:00:00Z', '2026-06-01T00:00:00Z', 1],
    ['when it ends', '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z', 1],
    ['when it ends, written in another time zone', '2026-06-01T02:00:00+02:00', '2026-06-01T00:00:00Z', 1],
    ['before it ends, though the text sorts after it', '2026-06-01T01:00:00+02:00', '2026-06-01T00:00:00Z', 0],
  ])('looks at a rule that starts %s', (_label, startsAt, endsAt, count) => {
    expect(find('INVERTED_SCHEDULE', [first({ startsAt, endsAt })])).toHaveLength(count);
  });

  it('is an error', () => {
    expect(checkRules({ rules: [first({ startsAt: '2026-07-01T00:00:00Z', endsAt: '2026-06-01T00:00:00Z' })] })).toEqual([
      {
        code: 'INVERTED_SCHEDULE',
        severity: 'ERROR',
        ruleId: 'FIRST',
        relatedRuleIds: [],
        message: expect.stringContaining('2026-07-01T00:00:00Z'),
      },
    ]);
  });

  it('keeps the rule out of the other checks, since it never runs', () => {
    const inverted = { startsAt: '2026-07-01T00:00:00Z', endsAt: '2026-06-01T00:00:00Z' };
    const findings = checkRules({ rules: [first({ ...inverted, code: 'X' }), second({ code: 'X' })] });
    expect(findings.map(({ code }) => code)).toEqual(['INVERTED_SCHEDULE']);
  });
});

describe('DUPLICATE_CODE', () => {
  const pair = (a: Partial<PromoRule>, b: Partial<PromoRule>, options = {}) =>
    find('DUPLICATE_CODE', [first({ code: 'SAVE', stackable: true, ...a }), second({ code: 'SAVE', ...b })], options);

  it('matches codes the way the engine does', () => {
    expect(pair({}, { code: ' save ' })).toEqual([
      {
        code: 'DUPLICATE_CODE',
        severity: 'WARNING',
        ruleId: 'SECOND',
        relatedRuleIds: ['FIRST'],
        message: expect.stringContaining('"SAVE"'),
      },
    ]);
    expect(pair({}, { code: 'SAVE2' })).toEqual([]);
  });

  it('reports each further rule once, with all the rules before it', () => {
    const rules = ['A', 'B', 'C'].map((id) => second({ id, code: 'SAVE' }));
    expect(find('DUPLICATE_CODE', rules).map(({ ruleId, relatedRuleIds }) => [ruleId, relatedRuleIds])).toEqual([
      ['B', ['A']],
      ['C', ['A', 'B']],
    ]);
  });

  it.each<[string, Partial<PromoRule>, Partial<PromoRule>]>([
    ['markets', { markets: ['US'] }, { markets: ['EU'] }],
    ['times', { endsAt: '2026-06-01T00:00:00Z' }, { startsAt: '2026-06-01T00:00:01Z' }],
    ['currencies', { effect: fixed('5.00', 'USD') }, { effect: fixed('5.00', 'EUR') }],
  ])('allows one code for rules with different %s', (_label, a, b) => {
    expect(pair(a, b)).toEqual([]);
  });

  it('counts a rule without markets as being in all of them', () => {
    expect(pair({ markets: ['US'] }, {})).toHaveLength(1);
    expect(pair({ markets: ['US'] }, { markets: [] })).toHaveLength(1);
  });

  it('counts both ends of a schedule, as the engine does', () => {
    const at = '2026-06-01T00:00:00Z';
    expect(pair({ endsAt: at }, { startsAt: at })).toHaveLength(1);
  });

  it('ignores a rule that has ended by asOf', () => {
    const ended = { endsAt: '2026-06-01T00:00:00Z' };
    expect(pair(ended, {}, { asOf: '2026-05-01T00:00:00Z' })).toHaveLength(1);
    expect(pair(ended, {}, { asOf: '2026-06-02T00:00:00Z' })).toEqual([]);
  });
});

describe('CURRENCY_MISMATCH', () => {
  const marketCurrencies = { US: 'USD', DE: 'EUR', FR: 'EUR' } as const;
  const check = (rule: Partial<PromoRule>) =>
    find('CURRENCY_MISMATCH', [first(rule)], { marketCurrencies });

  it('names the markets where the rule can never apply', () => {
    expect(check({ markets: ['US', 'DE', 'FR'], effect: fixed('5.00') })).toEqual([
      {
        code: 'CURRENCY_MISMATCH',
        severity: 'WARNING',
        ruleId: 'FIRST',
        relatedRuleIds: [],
        message: expect.stringMatching(/USD.*DE \(EUR\), FR \(EUR\)/),
      },
    ]);
  });

  it.each<[string, Partial<PromoRule>]>([
    ['minSubtotal', { minSubtotal: money('50.00') }],
    ['maxDiscount', { effect: { type: 'PERCENT_OFF_ORDER', percent: '10', maxDiscount: money('5.00') } }],
    ['bundle price', { effect: { type: 'BUNDLE', items: [{ sku: 'A', quantity: 2 }], price: money('5.00') } }],
    ['tiers', { effect: { type: 'TIERED_SPEND', tiers: [{ minSubtotal: money('5.00'), percent: '5' }] } }],
  ])('looks at the currency of the %s', (_label, rule) => {
    expect(check({ markets: ['DE'], ...rule })).toHaveLength(1);
    expect(check({ markets: ['US'], ...rule })).toEqual([]);
  });

  it('leaves alone what it cannot judge', () => {
    expect(check({ markets: ['DE'] })).toEqual([]);
    expect(check({ effect: fixed('5.00') })).toEqual([]);
    expect(check({ markets: ['JP', 'constructor'], effect: fixed('5.00') })).toEqual([]);
    expect(find('CURRENCY_MISMATCH', [first({ markets: ['DE'], effect: fixed('5.00') })])).toEqual([]);
  });

  it('finds a rule for every market whose currency none of them uses', () => {
    expect(check({ effect: fixed('5.00', 'CAD') })).toMatchObject([
      { ruleId: 'FIRST', message: expect.stringMatching(/CAD.*none of the listed markets/) },
    ]);
    expect(check({ effect: fixed('5.00', 'EUR') })).toEqual([]);
    expect(find('CURRENCY_MISMATCH', [first({ effect: fixed('5.00', 'CAD') })])).toEqual([]);
  });

  it('finds a rule that mixes currencies, even without a list of markets', () => {
    const mixed = first({ minSubtotal: money('50.00', 'EUR'), effect: fixed('5.00', 'USD') });
    expect(find('CURRENCY_MISMATCH', [mixed])).toMatchObject([
      { ruleId: 'FIRST', message: expect.stringContaining('more than one currency') },
    ]);
  });
});

describe('SHADOWED_RULE', () => {
  const shadowed = (rules: PromoRule[], options = {}) =>
    find('SHADOWED_RULE', rules, options).map(({ ruleId, relatedRuleIds }) => [ruleId, ...relatedRuleIds]);
  const SHADOWED = [['SECOND', 'FIRST']];

  it('finds a rule behind an unconditional non-stackable one', () => {
    expect(find('SHADOWED_RULE', [first(), second()])).toEqual([
      {
        code: 'SHADOWED_RULE',
        severity: 'WARNING',
        ruleId: 'SECOND',
        relatedRuleIds: ['FIRST'],
        message: expect.stringContaining('non-stackable'),
      },
    ]);
  });

  it('goes by priority, then id', () => {
    // Now the non-stackable rule comes last, and is the one that never gets in
    expect(shadowed([first({ priority: 30 }), second()])).toEqual([['FIRST', 'SECOND']]);
    expect(shadowed([first({ priority: 20 }), second()])).toEqual(SHADOWED);
    expect(shadowed([first({ id: 'Z', priority: 20 }), second()])).toEqual([['Z', 'SECOND']]);
  });

  it('finds a rule behind one in the same exclusivity group', () => {
    const inGroup = first({ stackable: true, exclusivityGroup: 'G' });
    expect(shadowed([inGroup, second({ exclusivityGroup: 'G' })])).toEqual(SHADOWED);
    expect(shadowed([inGroup, second({ exclusivityGroup: 'H' })])).toEqual([]);
  });

  it('finds a non-stackable rule behind one that always applies', () => {
    expect(shadowed([first({ stackable: true }), second({ stackable: false })])).toEqual(SHADOWED);
    expect(shadowed([first({ stackable: true }), second()])).toEqual([]);
  });

  describe('compares the conditions of the two rules', () => {
    type Case = [string, Partial<PromoRule>, Partial<PromoRule>, boolean];
    it.each<Case>([
      ['first is limited to a market', { markets: ['US'] }, {}, false],
      ['first covers the markets of the second', { markets: ['US', 'CA'] }, { markets: ['US'] }, true],
      ['first covers some of the markets', { markets: ['US'] }, { markets: ['US', 'CA'] }, false],
      ['first ends sooner', { endsAt: '2026-06-01T00:00:00Z' }, {}, false],
      ['first starts later', { startsAt: '2026-06-01T00:00:00Z' }, { startsAt: '2026-05-01T00:00:00Z' }, false],
      ['first covers the whole schedule', { startsAt: '2026-01-01T00:00:00Z' }, { startsAt: '2026-05-01T00:00:00Z' }, true],
      ['first needs a code', { code: 'X' }, {}, false],
      ['both need the same code', { code: 'X' }, { code: 'x' }, true],
      ['only the second needs a code', {}, { code: 'X' }, true],
      ['first needs a first order', { customerConditions: { firstOrderOnly: true } }, {}, false],
      ['both need a first order', { customerConditions: { firstOrderOnly: true } }, { customerConditions: { firstOrderOnly: true, segments: ['vip'] } }, true],
      ['first takes more segments', { customerConditions: { segments: ['vip', 'staff'] } }, { customerConditions: { segments: ['vip'] } }, true],
      ['first takes fewer segments', { customerConditions: { segments: ['vip'] } }, { customerConditions: { segments: ['vip', 'staff'] } }, false],
      ['first needs a tier', { customerConditions: { loyaltyTiers: ['gold'] } }, { customerConditions: { segments: ['vip'] } }, false],
      ['first needs a higher spend', { minSubtotal: money('50.00') }, { minSubtotal: money('40.00') }, false],
      ['first needs the same or a lower spend', { minSubtotal: money('50.00') }, { minSubtotal: money('50') }, true],
      ['first is in one currency', { effect: fixed('5.00') }, {}, false],
      ['both are in one currency', { effect: fixed('5.00') }, { effect: fixed('9.00') }, true],
      ['first targets a category', { appliesTo: { categories: ['shoes'] } }, {}, false],
      ['first targets more than the second', { appliesTo: { categories: ['shoes', 'bags'] } }, { appliesTo: { categories: ['shoes'] } }, true],
      ['first targets the SKU that the second names', { appliesTo: { skus: ['A'] } }, { effect: { type: 'PERCENT_OFF_SKU', targetSkus: ['A'], percent: '5' } }, true],
      ['first excludes a tag', { excludes: { tags: ['sale'] } }, {}, false],
      ['both exclude a tag', { excludes: { tags: ['sale'] } }, { excludes: { tags: ['sale', 'new'] } }, true],
      ['first names a SKU', { effect: { type: 'PERCENT_OFF_SKU', targetSkus: ['A'], percent: '5' } }, {}, false],
      ['first names more SKUs', { effect: { type: 'FIXED_OFF_SKU', targetSkus: ['A', 'B'], amount: money('1.00') } }, { effect: { type: 'FIXED_OFF_SKU', targetSkus: ['B'], amount: money('2.00') } }, true],
      ['first gives nothing', { effect: percent('0') }, {}, false],
      ['first is capped at nothing', { effect: { type: 'PERCENT_OFF_ORDER', percent: '10', maxDiscount: money('0.00') } }, { effect: fixed('5.00') }, false],
      ['first is a gift', { effect: { type: 'FREE_GIFT', sku: 'TOTE', quantity: 1 } }, {}, true],
      ['first is free shipping, which gives nothing when shipping is free', { effect: { type: 'FREE_SHIPPING' } }, {}, false],
      ['both are about shipping', { effect: { type: 'FREE_SHIPPING' } }, { effect: { type: 'PERCENT_OFF_SHIPPING', percent: '50' } }, true],
      ['first is a BOGO', { effect: { type: 'BOGO_ANY', buyQuantity: 1, getQuantity: 1 } }, {}, false],
      ['first is a price for any items', { effect: { type: 'BUNDLE_ANY', quantity: 1, price: money('1.00') } }, {}, false],
      ['first is tiered', { effect: { type: 'TIERED_SPEND', tiers: [{ minSubtotal: money('50.00'), percent: '5' }] } }, { effect: fixed('5.00') }, false],
    ])('%s', (_label, a, b, expected) => {
      expect(shadowed([first(a), second(b)])).toEqual(expected ? SHADOWED : []);
    });
  });

  it('uses the market currencies to see that a fixed amount always applies', () => {
    const rules = [first({ effect: fixed('5.00') }), second({ markets: ['US'] })];
    expect(shadowed(rules)).toEqual([]);
    expect(shadowed(rules, { marketCurrencies: { US: 'USD' } })).toEqual(SHADOWED);
    expect(shadowed(rules, { marketCurrencies: { US: 'CAD' } })).toEqual([]);
  });

  it('compares only the time that is left', () => {
    const rules = [first({ startsAt: '2026-03-01T00:00:00Z' }), second()];
    expect(shadowed(rules)).toEqual([]);
    expect(shadowed(rules, { asOf: '2026-04-01T00:00:00Z' })).toEqual(SHADOWED);
  });

  it('does not count a rule that can run out', () => {
    expect(shadowed([first(), second()], { limitedRuleIds: ['FIRST'] })).toEqual([]);
    expect(shadowed([first(), second()], { limitedRuleIds: ['SECOND'] })).toEqual(SHADOWED);
  });

  describe('with a stackable rule before the non-stackable one', () => {
    const opener = (overrides: Partial<PromoRule> = {}) =>
      first({ id: 'OPENER', priority: 1, stackable: true, ...overrides });

    it('says that the rule applies only after that one', () => {
      const rules = [opener({ code: 'X' }), first(), second()];
      expect(find('SHADOWED_RULE', rules)).toMatchObject([
        // FIRST itself still applies whenever the code is not entered
        { ruleId: 'SECOND', relatedRuleIds: ['FIRST'], message: expect.stringContaining('unless "OPENER"') },
      ]);
    });

    it('blames the rule that is never reached, not the one after it', () => {
      expect(shadowed([opener(), first(), second()])).toEqual([['FIRST', 'OPENER']]);
    });

    it('makes no exception for one that cannot open the way', () => {
      const always = [['SECOND', 'FIRST']];
      expect(shadowed([opener({ markets: ['US'] }), first(), second({ markets: ['CA'] })])).toEqual(always);
      expect(shadowed([opener({ code: 'X', stackable: false }), first(), second()])).toEqual(always);
      const group = { exclusivityGroup: 'G' };
      expect(shadowed([opener({ code: 'X', ...group }), first(), second(group)])).toEqual(always);
      expect(shadowed([opener({ code: 'X' }), first(), second({ stackable: false })])).toEqual(always);
    });
  });

  it('never calls a rule unreachable that the engine applies', () => {
    // Every pair of these, and some trios, priced on every one of these carts
    const variants: Partial<PromoRule>[] = [
      {}, { markets: ['US'] }, { code: 'X' }, { minSubtotal: money('50.00') }, { effect: fixed('5.00') },
      { appliesTo: { categories: ['shoes'] } }, { excludes: { categories: ['shoes'] } },
      { customerConditions: { segments: ['vip'] } }, { effect: { type: 'FREE_SHIPPING' } },
      { effect: { type: 'PERCENT_OFF_SKU', targetSkus: ['A'], percent: '10' } },
      { effect: { type: 'BOGO', buySku: 'A', buyQuantity: 1, getSku: 'B', getQuantity: 1 } },
      { effect: { type: 'FREE_GIFT', sku: 'TOTE', quantity: 1 } },
    ].flatMap((variant) => [
      { ...variant, stackable: true } as Partial<PromoRule>,
      { ...variant, stackable: false } as Partial<PromoRule>,
      { ...variant, stackable: true, exclusivityGroup: 'G' } as Partial<PromoRule>,
    ]);
    const item = (sku: string, amount: string, category: string) => ({ sku, quantity: 1, unitPrice: money(amount), category });
    const carts = [
      [item('A', '20.00', 'shoes')],
      [item('B', '20.00', 'bags')],
      [item('A', '40.00', 'shoes'), item('B', '40.00', 'bags')],
    ].flatMap((items) =>
      (['0.00', '10.00'] as const).flatMap((shipping) =>
        [['US', 'X'], ['CA', 'other']].flatMap(([market, code]) =>
          [['vip'], []].map((segments) => ({
            items, market: market!, codes: [code!], customer: { segments }, shippingCost: money(shipping),
          })),
        ),
      ),
    );
    let checked = 0;
    const verify = (rules: PromoRule[]) => {
      const findings = find('SHADOWED_RULE', rules);
      if (findings.length === 0) {
        return;
      }
      for (const cart of carts) {
        const { appliedRuleIds } = calculate({ ...cart, currency: 'USD', asOf: '2026-06-15T12:00:00.000Z', rules });
        for (const { ruleId, message } of findings) {
          const excused = message.includes('unless "OPENER"') && appliedRuleIds.includes('OPENER');
          if (appliedRuleIds.includes(ruleId) && !excused) {
            expect.fail(`${ruleId} applied in ${JSON.stringify({ rules, cart })}`);
          }
          checked += 1;
        }
      }
    };
    for (const a of variants) {
      for (const b of variants) {
        verify([first(a), second(b)]);
        verify([first({ id: 'OPENER', priority: 1, stackable: true, code: 'X' }), first(a), second(b)]);
      }
    }
    expect(checked).toBeGreaterThan(10_000);
  });
});
