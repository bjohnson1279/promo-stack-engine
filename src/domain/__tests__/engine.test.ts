import { describe, expect, it } from 'vitest';
import { Decimal } from 'decimal.js';
import { calculate, diff } from '../engine.js';
import { prorateLargestRemainder } from '../prorate.js';
import {
  DomainValidationError,
  type CartItem,
  type CustomerConditions,
  type CustomerDetails,
  type Money,
  type PromoEvaluationInput,
  type PromoRule,
  type QuantityTier,
} from '../types.js';

const AS_OF = '2026-06-15T12:00:00.000Z';

function makeBaseInput(
  overrides: Partial<PromoEvaluationInput> = {},
): PromoEvaluationInput {
  return {
    market: 'US',
    currency: 'USD',
    asOf: AS_OF,
    shippingCost: { amount: '10.00', currency: 'USD' },
    items: [
      { sku: 'SKU-A', quantity: 1, unitPrice: { amount: '10.00', currency: 'USD' } },
      { sku: 'SKU-B', quantity: 1, unitPrice: { amount: '10.00', currency: 'USD' } },
      { sku: 'SKU-C', quantity: 1, unitPrice: { amount: '10.00', currency: 'USD' } },
    ],
    rules: [],
    ...overrides,
  };
}

describe('prorateLargestRemainder', () => {
  it('allocates exact pennies with deterministic SKU tie-breaking', () => {
    const result = prorateLargestRemainder(new Decimal('10.00'), [
      { sku: 'SKU-C', weight: new Decimal('10.00') },
      { sku: 'SKU-A', weight: new Decimal('10.00') },
      { sku: 'SKU-B', weight: new Decimal('10.00') },
    ]);

    expect(result.get('SKU-A')?.toFixed(2)).toBe('3.34');
    expect(result.get('SKU-B')?.toFixed(2)).toBe('3.33');
    expect(result.get('SKU-C')?.toFixed(2)).toBe('3.33');

    const total = [...result.values()].reduce((acc, v) => acc.plus(v), new Decimal(0));
    expect(total.toFixed(2)).toBe('10.00');
  });

  it('breaks a tie by SKU when the tied shares differ in size', () => {
    // A third of each weight in cents: 33.33, 3.33, and 63.33, so all three tie for the last penny
    const result = prorateLargestRemainder(new Decimal('1.00'), [
      { sku: 'SKU-B', weight: new Decimal('0.10') },
      { sku: 'SKU-A', weight: new Decimal('1.00') },
      { sku: 'SKU-C', weight: new Decimal('1.90') },
    ]);
    expect([...result].map(([sku, amount]) => [sku, amount.toFixed(2)])).toEqual([
      ['SKU-B', '0.03'],
      ['SKU-A', '0.34'],
      ['SKU-C', '0.63'],
    ]);
  });

  it('guarantees exact penny sum on unequal weights', () => {
    const result = prorateLargestRemainder(new Decimal('7.00'), [
      { sku: 'SKU-1', weight: new Decimal('19.99') },
      { sku: 'SKU-2', weight: new Decimal('34.50') },
      { sku: 'SKU-3', weight: new Decimal('12.25') },
    ]);

    const total = [...result.values()].reduce((acc, v) => acc.plus(v), new Decimal(0));
    expect(total.toFixed(2)).toBe('7.00');
  });
});

describe('calculate()', () => {
  it('prorates fixed order discounts to the exact penny with SKU tie-breaking', () => {
    const rule: PromoRule = {
      id: 'FIXED-10',
      name: '$10 off order',
      priority: 10,
      stackable: true,
      effect: {
        type: 'FIXED_OFF_ORDER',
        amount: { amount: '10.00', currency: 'USD' },
      },
    };

    const result = calculate(makeBaseInput({ rules: [rule] }));

    expect(result.originalSubtotal.amount).toBe('30.00');
    expect(result.totalItemDiscount.amount).toBe('10.00');
    expect(result.finalSubtotal.amount).toBe('20.00');
    expect(result.grandTotal.amount).toBe('30.00'); // 20.00 + 10.00 shipping

    const bySku = new Map(result.lineItems.map((l) => [l.sku, l]));
    expect(bySku.get('SKU-A')?.totalDiscount.amount).toBe('3.34');
    expect(bySku.get('SKU-B')?.totalDiscount.amount).toBe('3.33');
    expect(bySku.get('SKU-C')?.totalDiscount.amount).toBe('3.33');
    expect(bySku.get('SKU-A')?.finalSubtotal.amount).toBe('6.66');
    expect(bySku.get('SKU-B')?.finalSubtotal.amount).toBe('6.67');
    expect(bySku.get('SKU-C')?.finalSubtotal.amount).toBe('6.67');
  });

  it('is strictly invariant to input item and rule ordering', () => {
    const itemsA: CartItem[] = [
      { sku: 'SKU-A', quantity: 2, unitPrice: { amount: '15.00', currency: 'USD' } },
      { sku: 'SKU-B', quantity: 1, unitPrice: { amount: '25.00', currency: 'USD' } },
      { sku: 'SKU-C', quantity: 3, unitPrice: { amount: '5.00', currency: 'USD' } },
    ];
    const itemsB: CartItem[] = [itemsA[2]!, itemsA[0]!, itemsA[1]!];

    const rulesA: PromoRule[] = [
      {
        id: 'RULE-PCT-10',
        name: '10% off order',
        priority: 10,
        stackable: true,
        effect: { type: 'PERCENT_OFF_ORDER', percent: '10' },
      },
      {
        id: 'RULE-SKU-20',
        name: '20% off SKU-B',
        priority: 5,
        stackable: true,
        effect: { type: 'PERCENT_OFF_SKU', targetSkus: ['SKU-B'], percent: '20' },
      },
      {
        id: 'RULE-FREE-SHIP',
        name: 'Free Shipping',
        priority: 20,
        stackable: true,
        effect: { type: 'FREE_SHIPPING' },
      },
    ];
    const rulesB: PromoRule[] = [rulesA[2]!, rulesA[0]!, rulesA[1]!];

    const resA = calculate(makeBaseInput({ items: itemsA, rules: rulesA }));
    const resB = calculate(makeBaseInput({ items: itemsB, rules: rulesB }));

    expect(resA.evaluationId).toBe(resB.evaluationId);
    expect(resA).toEqual(resB);
  });

  it('clamps line item totals and grand total at zero floor when discounts exceed cart value', () => {
    const result = calculate(
      makeBaseInput({
        shippingCost: { amount: '0.00', currency: 'USD' },
        rules: [
          {
            id: 'MEGA-FIXED',
            name: '$500 off order',
            priority: 1,
            stackable: true,
            effect: {
              type: 'FIXED_OFF_ORDER',
              amount: { amount: '500.00', currency: 'USD' },
            },
          },
          {
            id: 'EXTRA-PCT',
            name: '50% off after mega fixed',
            priority: 2,
            stackable: true,
            effect: {
              type: 'PERCENT_OFF_ORDER',
              percent: '50',
            },
          },
        ],
      }),
    );

    expect(result.originalSubtotal.amount).toBe('30.00');
    expect(result.totalItemDiscount.amount).toBe('30.00');
    expect(result.finalSubtotal.amount).toBe('0.00');
    expect(result.grandTotal.amount).toBe('0.00');
    expect(result.lineItems.every((l) => l.finalSubtotal.amount === '0.00')).toBe(true);
    expect(result.appliedRuleIds).toEqual(['MEGA-FIXED']);
    expect(result.rejectedPromos).toContainEqual(
      expect.objectContaining({ ruleId: 'EXTRA-PCT', reason: 'NO_ELIGIBLE_ITEMS' }),
    );
  });

  it('enforces mutual exclusion for exclusivityGroup and non-stackable rules', () => {
    const result = calculate(
      makeBaseInput({
        rules: [
          {
            id: 'ORDER-A',
            name: '10% off group',
            priority: 10,
            exclusivityGroup: 'ORDER_PROMO',
            stackable: true,
            effect: { type: 'PERCENT_OFF_ORDER', percent: '10' },
          },
          {
            id: 'ORDER-B',
            name: '25% off same group lower priority',
            priority: 20,
            exclusivityGroup: 'ORDER_PROMO',
            stackable: true,
            effect: { type: 'PERCENT_OFF_ORDER', percent: '25' },
          },
          {
            id: 'NON-STACK-LATE',
            name: 'Non-stackable lower priority',
            priority: 30,
            stackable: false,
            effect: { type: 'FREE_SHIPPING' },
          },
        ],
      }),
    );

    expect(result.appliedRuleIds).toEqual(['ORDER-A']);
    expect(result.rejectedPromos).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ruleId: 'ORDER-B',
          reason: 'EXCLUSIVITY_CONFLICT',
          conflictingRuleId: 'ORDER-A',
        }),
        expect.objectContaining({
          ruleId: 'NON-STACK-LATE',
          reason: 'EXCLUSIVITY_CONFLICT',
          conflictingRuleId: 'ORDER-A',
        }),
      ]),
    );
  });

  it('supports BOGO, market filtering, schedule windows, and throws DomainValidationError on currency mismatch', () => {
    const result = calculate(
      makeBaseInput({
        items: [
          { sku: 'SHIRT', quantity: 3, unitPrice: { amount: '20.00', currency: 'USD' } },
        ],
        rules: [
          {
            id: 'BOGO-SHIRT',
            name: 'Buy 2 Get 1 Free',
            priority: 1,
            markets: ['US', 'CA'],
            startsAt: '2026-06-01T00:00:00.000Z',
            endsAt: '2026-06-30T23:59:59.000Z',
            stackable: true,
            effect: {
              type: 'BOGO',
              buySku: 'SHIRT',
              buyQuantity: 2,
              getSku: 'SHIRT',
              getQuantity: 1,
            },
          },
          {
            id: 'EU-ONLY',
            name: 'EU market only',
            priority: 2,
            markets: ['EU'],
            stackable: true,
            effect: { type: 'FREE_SHIPPING' },
          },
          {
            id: 'EXPIRED-PROMO',
            name: 'Expired promo',
            priority: 3,
            endsAt: '2026-06-01T00:00:00.000Z',
            stackable: true,
            effect: { type: 'FREE_SHIPPING' },
          },
        ],
      }),
    );

    expect(result.appliedRuleIds).toEqual(['BOGO-SHIRT']);
    expect(result.totalItemDiscount.amount).toBe('20.00');
    expect(result.finalSubtotal.amount).toBe('40.00');
    expect(result.rejectedPromos).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ruleId: 'EU-ONLY', reason: 'MARKET_MISMATCH' }),
        expect.objectContaining({ ruleId: 'EXPIRED-PROMO', reason: 'NOT_ACTIVE' }),
      ]),
    );

    expect(() =>
      calculate(
        makeBaseInput({
          items: [
            { sku: 'BAD-CURR', quantity: 1, unitPrice: { amount: '10.00', currency: 'EUR' } },
          ],
        }),
      ),
    ).toThrow(DomainValidationError);
  });

  it('applies percentage vs. fixed-amount promos sequentially according to priority order', () => {
    const items: CartItem[] = [
      { sku: 'SKU-A', quantity: 1, unitPrice: { amount: '100.00', currency: 'USD' } },
    ];

    // Percent (10%) first -> $90.00, then Fixed ($10) -> $80.00
    const percentFirst = calculate(
      makeBaseInput({
        items,
        shippingCost: { amount: '0.00', currency: 'USD' },
        rules: [
          {
            id: 'PCT-10',
            name: '10% off',
            priority: 1,
            stackable: true,
            effect: { type: 'PERCENT_OFF_ORDER', percent: '10' },
          },
          {
            id: 'FIX-10',
            name: '$10 off',
            priority: 2,
            stackable: true,
            effect: { type: 'FIXED_OFF_ORDER', amount: { amount: '10.00', currency: 'USD' } },
          },
        ],
      }),
    );

    // Fixed ($10) first -> $90.00, then Percent (10% of $90 = $9) -> $81.00
    const fixedFirst = calculate(
      makeBaseInput({
        items,
        shippingCost: { amount: '0.00', currency: 'USD' },
        rules: [
          {
            id: 'FIX-10',
            name: '$10 off',
            priority: 1,
            stackable: true,
            effect: { type: 'FIXED_OFF_ORDER', amount: { amount: '10.00', currency: 'USD' } },
          },
          {
            id: 'PCT-10',
            name: '10% off',
            priority: 2,
            stackable: true,
            effect: { type: 'PERCENT_OFF_ORDER', percent: '10' },
          },
        ],
      }),
    );

    expect(percentFirst.appliedRuleIds).toEqual(['PCT-10', 'FIX-10']);
    expect(percentFirst.totalItemDiscount.amount).toBe('20.00');
    expect(percentFirst.grandTotal.amount).toBe('80.00');

    expect(fixedFirst.appliedRuleIds).toEqual(['FIX-10', 'PCT-10']);
    expect(fixedFirst.totalItemDiscount.amount).toBe('19.00');
    expect(fixedFirst.grandTotal.amount).toBe('81.00');
  });

  it('enforces minimum-spend gates on exact subtotal boundaries', () => {
    const rule: PromoRule = {
      id: 'MIN-50',
      name: '$5 off orders $50+',
      priority: 10,
      minSubtotal: { amount: '50.00', currency: 'USD' },
      stackable: true,
      effect: { type: 'FIXED_OFF_ORDER', amount: { amount: '5.00', currency: 'USD' } },
    };

    const belowThreshold = calculate(
      makeBaseInput({
        items: [{ sku: 'SKU-A', quantity: 1, unitPrice: { amount: '49.99', currency: 'USD' } }],
        rules: [rule],
      }),
    );
    expect(belowThreshold.appliedRuleIds).toEqual([]);
    expect(belowThreshold.totalItemDiscount.amount).toBe('0.00');
    expect(belowThreshold.rejectedPromos).toContainEqual(
      expect.objectContaining({ ruleId: 'MIN-50', reason: 'MIN_SUBTOTAL_NOT_MET' }),
    );

    const exactThreshold = calculate(
      makeBaseInput({
        items: [{ sku: 'SKU-A', quantity: 1, unitPrice: { amount: '50.00', currency: 'USD' } }],
        rules: [rule],
      }),
    );
    expect(exactThreshold.appliedRuleIds).toEqual(['MIN-50']);
    expect(exactThreshold.totalItemDiscount.amount).toBe('5.00');
    expect(exactThreshold.finalSubtotal.amount).toBe('45.00');
  });

  it('gives higher-priority non-stackable promos strict precedence with ID tie-breaking', () => {
    const result = calculate(
      makeBaseInput({
        rules: [
          {
            id: 'NON-STACK-B',
            name: 'Non-stackable tie-break loser',
            priority: 5,
            stackable: false,
            effect: { type: 'PERCENT_OFF_ORDER', percent: '50' },
          },
          {
            id: 'NON-STACK-A',
            name: 'Non-stackable tie-break winner',
            priority: 5,
            stackable: false,
            effect: { type: 'PERCENT_OFF_ORDER', percent: '20' },
          },
          {
            id: 'STACK-LATER',
            name: 'Stackable blocked by non-stackable winner',
            priority: 10,
            stackable: true,
            effect: { type: 'FREE_SHIPPING' },
          },
        ],
      }),
    );

    expect(result.appliedRuleIds).toEqual(['NON-STACK-A']);
    expect(result.totalItemDiscount.amount).toBe('6.00');
    expect(result.shippingDiscount.amount).toBe('0.00');
    expect(result.rejectedPromos).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ruleId: 'NON-STACK-B',
          reason: 'EXCLUSIVITY_CONFLICT',
          conflictingRuleId: 'NON-STACK-A',
        }),
        expect.objectContaining({
          ruleId: 'STACK-LATER',
          reason: 'EXCLUSIVITY_CONFLICT',
          conflictingRuleId: 'NON-STACK-A',
        }),
      ]),
    );
  });

  it('maintains exact penny rounding consistency across stacked uneven-price golden fixture', () => {
    const result = calculate(
      makeBaseInput({
        shippingCost: { amount: '7.95', currency: 'USD' },
        items: [
          { sku: 'SKU-1', quantity: 3, unitPrice: { amount: '19.99', currency: 'USD' } }, // 59.97
          { sku: 'SKU-2', quantity: 1, unitPrice: { amount: '33.33', currency: 'USD' } }, // 33.33
          { sku: 'SKU-3', quantity: 2, unitPrice: { amount: '7.17', currency: 'USD' } },  // 14.34
        ],
        rules: [
          {
            id: 'SKU-7.5',
            name: '7.5% off SKU-1 and SKU-3',
            priority: 1,
            stackable: true,
            effect: { type: 'PERCENT_OFF_SKU', targetSkus: ['SKU-1', 'SKU-3'], percent: '7.5' },
          },
          {
            id: 'ORDER-15',
            name: '15% off order',
            priority: 2,
            stackable: true,
            effect: { type: 'PERCENT_OFF_ORDER', percent: '15' },
          },
          {
            id: 'FIX-5',
            name: '$5 off order',
            priority: 3,
            stackable: true,
            effect: { type: 'FIXED_OFF_ORDER', amount: { amount: '5.00', currency: 'USD' } },
          },
        ],
      }),
    );

    const sumOriginal = result.lineItems.reduce(
      (acc, l) => acc.plus(l.originalSubtotal.amount),
      new Decimal(0),
    );
    const sumDiscount = result.lineItems.reduce(
      (acc, l) => acc.plus(l.totalDiscount.amount),
      new Decimal(0),
    );
    const sumFinal = result.lineItems.reduce(
      (acc, l) => acc.plus(l.finalSubtotal.amount),
      new Decimal(0),
    );

    expect(result.originalSubtotal.amount).toBe('107.64');
    expect(sumOriginal.toFixed(2)).toBe(result.originalSubtotal.amount);
    expect(sumDiscount.toFixed(2)).toBe(result.totalItemDiscount.amount);
    expect(sumFinal.toFixed(2)).toBe(result.finalSubtotal.amount);
    expect(sumOriginal.minus(sumDiscount).toFixed(2)).toBe(result.finalSubtotal.amount);
    expect(sumFinal.plus(result.finalShipping.amount).toFixed(2)).toBe(result.grandTotal.amount);
  });
});

describe('evaluationId and unit prices', () => {
  const idFor = (amount: string) =>
    calculate(makeBaseInput({
      items: [{ sku: 'BOLT', quantity: 100, unitPrice: { amount, currency: 'USD' } }],
    })).evaluationId;

  it('tells apart prices that differ by less than a cent', () => {
    expect(idFor('0.0149')).not.toBe(idFor('0.01'));
  });

  it('is the same however a price is written', () => {
    expect(idFor('0.5')).toBe(idFor('0.50'));
    expect(idFor('0.5000')).toBe(idFor('0.50'));
    expect(idFor('0.0140')).toBe(idFor('0.014'));
  });

  it('stays the same as before for prices in whole cents', () => {
    expect(idFor('0.50')).toBe('1df0696d963db538a0ae05b80a983de62372acc4c0e9e4c7ac6aa01e285451a8');
  });
});

describe('coupon codes', () => {
  const vip: PromoRule = {
    id: 'VIP',
    code: 'VIP50',
    name: '50% off with code',
    priority: 1,
    stackable: true,
    effect: { type: 'PERCENT_OFF_ORDER', percent: '50' },
  };

  it.each([
    ['no codes field', undefined],
    ['empty codes', []],
    ['a different code', ['OTHER']],
    ['a blank code', ['  ']],
  ])('rejects a coded rule given %s', (_label, codes) => {
    const result = calculate(makeBaseInput({ rules: [vip], ...(codes ? { codes } : {}) }));

    expect(result.appliedRuleIds).toEqual([]);
    expect(result.totalDiscount.amount).toBe('0.00');
    expect(result.rejectedPromos).toEqual([
      expect.objectContaining({ ruleId: 'VIP', reason: 'CODE_NOT_PROVIDED' }),
    ]);
  });

  it('does not reveal the required code when rejecting', () => {
    const result = calculate(makeBaseInput({ rules: [vip] }));
    expect(JSON.stringify(result)).not.toContain('VIP50');
  });

  it('applies a coded rule when the code matches, ignoring case and outer whitespace', () => {
    const result = calculate(makeBaseInput({ rules: [vip], codes: [' vip50 '] }));
    expect(result.appliedRuleIds).toEqual(['VIP']);
    expect(result.totalItemDiscount.amount).toBe('15.00');
  });

  it('hashes equivalent code lists identically and different ones differently', () => {
    const idFor = (codes?: string[]) =>
      calculate(makeBaseInput({ rules: [vip], ...(codes ? { codes } : {}) })).evaluationId;

    expect(idFor(['b', 'A', 'a'])).toBe(idFor(['A', 'B']));
    expect(idFor([])).toBe(idFor());
    expect(idFor(['VIP50'])).not.toBe(idFor());
  });
});

describe('rules that do not apply claim no exclusivity', () => {
  const missingSku: PromoRule['effect'] = {
    type: 'PERCENT_OFF_SKU',
    targetSkus: ['NOT-IN-CART'],
    percent: '10',
  };
  const good: PromoRule = {
    id: 'GOOD',
    name: '20% off',
    priority: 2,
    stackable: true,
    effect: { type: 'PERCENT_OFF_ORDER', percent: '20' },
  };

  it('lets a later rule apply after a non-stackable rule finds no eligible items', () => {
    const dead: PromoRule = {
      id: 'DEAD', name: 'dead', priority: 1, stackable: false, effect: missingSku,
    };
    const result = calculate(makeBaseInput({ rules: [dead, good] }));

    expect(result.appliedRuleIds).toEqual(['GOOD']);
    expect(result.rejectedPromos).toEqual([
      expect.objectContaining({ ruleId: 'DEAD', reason: 'NO_ELIGIBLE_ITEMS' }),
    ]);
  });

  it('lets a later group member apply after the first finds no eligible items', () => {
    const dead: PromoRule = {
      id: 'DEAD', name: 'dead', priority: 1, stackable: true, exclusivityGroup: 'G', effect: missingSku,
    };
    const result = calculate(makeBaseInput({ rules: [dead, { ...good, exclusivityGroup: 'G' }] }));
    expect(result.appliedRuleIds).toEqual(['GOOD']);
  });

  it('lets a non-stackable rule apply when every earlier rule was skipped', () => {
    const dead: PromoRule = {
      id: 'DEAD', name: 'dead', priority: 1, stackable: true, effect: missingSku,
    };
    const result = calculate(makeBaseInput({ rules: [dead, { ...good, stackable: false }] }));
    expect(result.appliedRuleIds).toEqual(['GOOD']);
  });

  it('still blocks later rules once a non-stackable rule has applied', () => {
    const first: PromoRule = { ...good, id: 'FIRST', priority: 1, stackable: false };
    const result = calculate(makeBaseInput({ rules: [first, good] }));
    expect(result.appliedRuleIds).toEqual(['FIRST']);
    expect(result.rejectedPromos).toEqual([
      expect.objectContaining({
        ruleId: 'GOOD', reason: 'EXCLUSIVITY_CONFLICT', conflictingRuleId: 'FIRST',
      }),
    ]);
  });
});

describe('BOGO unit consumption', () => {
  const item = (sku: string, quantity: number): CartItem => ({
    sku, quantity, unitPrice: { amount: '10.00', currency: 'USD' },
  });
  const bogo = (
    id: string, priority: number, buySku: string, buyQuantity: number, getSku: string,
    getQuantity: number, discountPercent = '100', maxPerOrder?: number,
  ): PromoRule => ({
    id, name: id, priority, stackable: true,
    effect: {
      type: 'BOGO', buySku, buyQuantity, getSku, getQuantity, discountPercent,
      ...(maxPerOrder !== undefined ? { maxPerOrder } : {}),
    },
  });

  it('does not make everything free when two BOGO rules mirror each other', () => {
    const result = calculate(makeBaseInput({
      items: [item('A', 2), item('B', 2)],
      rules: [bogo('AB', 1, 'A', 1, 'B', 1), bogo('BA', 2, 'B', 1, 'A', 1)],
    }));
    expect(result.appliedRuleIds).toEqual(['AB']);
    expect(result.totalItemDiscount.amount).toBe('20.00');
    expect(result.rejectedPromos).toEqual([
      expect.objectContaining({ ruleId: 'BA', reason: 'NO_ELIGIBLE_ITEMS' }),
    ]);
  });

  it('does not discount the same units under two same-SKU BOGO rules', () => {
    const result = calculate(makeBaseInput({
      items: [item('A', 2)],
      rules: [bogo('ONE', 1, 'A', 1, 'A', 1, '50'), bogo('TWO', 2, 'A', 1, 'A', 1, '50')],
    }));
    expect(result.appliedRuleIds).toEqual(['ONE']);
    expect(result.totalItemDiscount.amount).toBe('5.00');
  });

  it('leaves unused units available to a later BOGO rule', () => {
    // AB is limited by the single B, so it uses one A and leaves two for AA.
    const result = calculate(makeBaseInput({
      items: [item('A', 3), item('B', 1)],
      rules: [bogo('AB', 1, 'A', 1, 'B', 1), bogo('AA', 2, 'A', 1, 'A', 1)],
    }));
    expect(result.appliedRuleIds).toEqual(['AB', 'AA']);
    expect(result.totalItemDiscount.amount).toBe('20.00');
  });

  it.each<[string, string, number, number | undefined, string]>([
    ['two SKUs without a cap', 'B', 1, undefined, '60.00'],
    ['two SKUs, one use', 'B', 1, 1, '10.00'],
    ['two SKUs, two uses', 'B', 1, 2, '20.00'],
    ['two free units per use', 'B', 2, 2, '40.00'],
    ['a cap above what the cart earns', 'B', 1, 50, '60.00'],
    ['one SKU without a cap', 'A', 1, undefined, '30.00'],
    ['one SKU, two uses', 'A', 1, 2, '20.00'],
  ])('limits the uses in one order: %s', (_label, getSku, getQuantity, maxPerOrder, total) => {
    const result = calculate(makeBaseInput({
      items: [item('A', 6), item('B', 8)],
      rules: [bogo('CAPPED', 1, 'A', 1, getSku, getQuantity, '100', maxPerOrder)],
    }));
    expect(result.totalItemDiscount.amount).toBe(total);
  });

  it('leaves the units past the cap to a later offer', () => {
    // AB uses one A and one B, which leaves two of A for AA
    const result = calculate(makeBaseInput({
      items: [item('A', 3), item('B', 3)],
      rules: [bogo('AB', 1, 'A', 1, 'B', 1, '100', 1), bogo('AA', 2, 'A', 1, 'A', 1)],
    }));
    expect(result.appliedRuleIds).toEqual(['AB', 'AA']);
    expect(result.totalItemDiscount.amount).toBe('20.00');
  });

  it('throws DomainValidationError for a cap that is not a positive integer', () => {
    for (const cap of [0, -1, 1.5]) {
      expect(() => calculate(makeBaseInput({
        items: [item('A', 2)], rules: [bogo('AB', 1, 'A', 1, 'B', 1, '100', cap)],
      }))).toThrow(DomainValidationError);
    }
  });

  it('does not count a gift at 0.00 as a bought unit', () => {
    const rules = [bogo('BUY-GIFT', 1, 'GIFT', 1, 'A', 1)];
    const withGiftAt = (amount: string) =>
      calculate(makeBaseInput({
        items: [{ ...item('GIFT', 1), unitPrice: { amount, currency: 'USD' } }, item('A', 1)],
        rules,
      }));
    expect(withGiftAt('0.00').appliedRuleIds).toEqual([]);
    expect(withGiftAt('0.00').rejectedPromos[0]?.reason).toBe('NO_ELIGIBLE_ITEMS');
    expect(withGiftAt('5.00').appliedRuleIds).toEqual(['BUY-GIFT']);
  });

  it('shows a fractional percentage unrounded in the audit trail', () => {
    const result = calculate(makeBaseInput({
      items: [item('A', 2)],
      rules: [bogo('BOGO', 1, 'A', 1, 'A', 1, '12.5')],
    }));
    expect(result.auditTrail.find(({ action }) => action === 'APPLY')?.detail).toContain('at 12.5% off');
  });

  it('uses no units when a BOGO rule produces no discount', () => {
    const result = calculate(makeBaseInput({
      items: [item('A', 2)],
      rules: [bogo('ZERO', 1, 'A', 1, 'A', 1, '0'), bogo('REAL', 2, 'A', 1, 'A', 1)],
    }));
    expect(result.appliedRuleIds).toEqual(['REAL']);
    expect(result.totalItemDiscount.amount).toBe('10.00');
  });

  const percentOff = (id: string, priority: number, percent: string): PromoRule => ({
    id, name: id, priority, stackable: true, effect: { type: 'PERCENT_OFF_ORDER', percent },
  });

  it.each([
    ['before', 1],
    ['after', 3],
  ])('charges 5.00 for two 10.00 items when a half-price rule applies %s BOGO', (_label, percentPriority) => {
    const result = calculate(makeBaseInput({
      items: [item('A', 2)],
      rules: [percentOff('HALF', percentPriority, '50'), bogo('BOGO', 2, 'A', 1, 'A', 1)],
    }));
    expect(result.appliedRuleIds).toHaveLength(2);
    expect(result.finalSubtotal.amount).toBe('5.00');
  });

  it('spreads a fixed discount over the units before pricing the free one', () => {
    // $30 - $10 = $20 across three units, so the free unit is worth $6.67.
    const result = calculate(makeBaseInput({
      items: [item('A', 3)],
      rules: [
        {
          id: 'TEN', name: '$10 off', priority: 1, stackable: true,
          effect: { type: 'FIXED_OFF_ORDER', amount: { amount: '10.00', currency: 'USD' } },
        },
        bogo('BOGO', 2, 'A', 2, 'A', 1),
      ],
    }));
    expect(result.finalSubtotal.amount).toBe('13.33');
  });

  it('does not lower the price of remaining units because another BOGO made one free', () => {
    const result = calculate(makeBaseInput({
      items: [item('A', 1), item('B', 2), item('C', 1)],
      rules: [bogo('AB', 1, 'A', 1, 'B', 1), bogo('CB', 2, 'C', 1, 'B', 1)],
    }));
    expect(result.appliedRuleIds).toEqual(['AB', 'CB']);
    expect(result.totalItemDiscount.amount).toBe('20.00');
  });

  it('prices remaining units correctly when a discount lands between two BOGO rules', () => {
    // B: one free, the other halved to $5 and then free. A and C are halved to $5 each.
    const result = calculate(makeBaseInput({
      items: [item('A', 1), item('B', 2), item('C', 1)],
      rules: [
        bogo('AB', 1, 'A', 1, 'B', 1),
        percentOff('HALF', 2, '50'),
        bogo('CB', 3, 'C', 1, 'B', 1),
      ],
    }));
    expect(result.finalSubtotal.amount).toBe('10.00');
  });
});

describe('item targeting and exclusions', () => {
  const usd = (amount: string) => ({ amount, currency: 'USD' as const });
  const cart: CartItem[] = [
    { sku: 'BOOT', quantity: 1, unitPrice: usd('100.00'), category: 'shoes', tags: ['winter', 'sale'] },
    { sku: 'GIFT', quantity: 1, unitPrice: usd('50.00'), category: 'gift-cards' },
    { sku: 'PLAIN', quantity: 1, unitPrice: usd('10.00') },
    { sku: 'SANDAL', quantity: 1, unitPrice: usd('40.00'), category: 'shoes', tags: ['summer'] },
  ];
  const tenPercent: PromoRule = {
    id: 'R', name: 'R', priority: 1, stackable: true,
    effect: { type: 'PERCENT_OFF_ORDER', percent: '10' },
  };
  const run = (overrides: Partial<PromoRule>, items = cart) =>
    calculate(makeBaseInput({ items, rules: [{ ...tenPercent, ...overrides }] }));
  const discountedSkus = (result: ReturnType<typeof calculate>) =>
    result.lineItems.filter((l) => l.totalDiscount.amount !== '0.00').map((l) => l.sku);

  it.each<[string, Partial<PromoRule>, string[], string]>([
    ['a category', { appliesTo: { categories: ['shoes'] } }, ['BOOT', 'SANDAL'], '14.00'],
    ['a tag', { appliesTo: { tags: ['summer'] } }, ['SANDAL'], '4.00'],
    ['a SKU', { appliesTo: { skus: ['PLAIN'] } }, ['PLAIN'], '1.00'],
    ['any of several criteria', { appliesTo: { categories: ['gift-cards'], tags: ['winter'] } }, ['BOOT', 'GIFT'], '15.00'],
    ['everything except a category', { excludes: { categories: ['gift-cards'] } }, ['BOOT', 'PLAIN', 'SANDAL'], '15.00'],
    ['a category except a tag', { appliesTo: { categories: ['shoes'] }, excludes: { tags: ['sale'] } }, ['SANDAL'], '4.00'],
  ])('discounts only %s', (_label, scope, skus, discount) => {
    const result = run(scope);
    expect(discountedSkus(result)).toEqual(skus);
    expect(result.totalItemDiscount.amount).toBe(discount);
  });

  it('matches categories and tags exactly, including case', () => {
    expect(run({ appliesTo: { categories: ['Shoes'], tags: ['Summer'] } }).appliedRuleIds).toEqual([]);
  });

  it('caps a fixed discount at the value of the targeted items', () => {
    const result = run({
      appliesTo: { tags: ['summer'] },
      effect: { type: 'FIXED_OFF_ORDER', amount: usd('60.00') },
    });
    expect(discountedSkus(result)).toEqual(['SANDAL']);
    expect(result.totalItemDiscount.amount).toBe('40.00');
  });

  it('removes excluded items from a SKU discount', () => {
    const result = run({
      excludes: { tags: ['sale'] },
      effect: { type: 'PERCENT_OFF_SKU', targetSkus: ['BOOT', 'SANDAL'], percent: '50' },
    });
    expect(discountedSkus(result)).toEqual(['SANDAL']);
  });

  it.each([['buy', 'BOOT', 'PLAIN'], ['get', 'PLAIN', 'BOOT']])(
    'does not apply BOGO when the %s item is excluded',
    (_label, buySku, getSku) => {
      const effect: PromoRule['effect'] = { type: 'BOGO', buySku, buyQuantity: 1, getSku, getQuantity: 1 };
      expect(run({ effect }).appliedRuleIds).toEqual(['R']);
      const excluded = run({ effect, excludes: { tags: ['sale'] } });
      expect(excluded.rejectedPromos).toEqual([
        expect.objectContaining({ ruleId: 'R', reason: 'NO_ELIGIBLE_ITEMS' }),
      ]);
    },
  );

  it('gives free shipping only when the cart holds a targeted item', () => {
    const effect: PromoRule['effect'] = { type: 'FREE_SHIPPING' };
    expect(run({ effect, appliesTo: { tags: ['summer'] } }).finalShipping.amount).toBe('0.00');

    const missing = run({ effect, appliesTo: { tags: ['spring'] } });
    expect(missing.finalShipping.amount).toBe('10.00');
    expect(missing.rejectedPromos).toEqual([
      expect.objectContaining({ ruleId: 'R', reason: 'NO_ELIGIBLE_ITEMS' }),
    ]);
  });

  it('checks minSubtotal against the whole cart, not just the targeted items', () => {
    const result = run({ appliesTo: { tags: ['summer'] }, minSubtotal: usd('200.00') });
    expect(result.appliedRuleIds).toEqual(['R']);
  });

  it('claims no exclusivity when no item is targeted', () => {
    const result = calculate(makeBaseInput({
      items: cart,
      rules: [
        { ...tenPercent, id: 'MISS', stackable: false, appliesTo: { categories: ['hats'] } },
        { ...tenPercent, id: 'HIT', priority: 2 },
      ],
    }));
    expect(result.appliedRuleIds).toEqual(['HIT']);
  });

  it.each<[string, Partial<PromoRule>]>([
    ['an empty appliesTo', { appliesTo: {} }],
    ['an excludes with only empty lists', { excludes: { skus: [], tags: [] } }],
    ['a blank value', { appliesTo: { categories: [' '] } }],
  ])('throws DomainValidationError for %s', (_label, scope) => {
    expect(() => run(scope)).toThrow(DomainValidationError);
  });
});

describe('spend tiers', () => {
  const usd = (amount: string) => ({ amount, currency: 'USD' as const });
  const spendTiers: PromoRule = {
    id: 'SPEND', name: 'Spend more, save more', priority: 5, stackable: true,
    effect: {
      type: 'TIERED_SPEND',
      tiers: [
        { minSubtotal: usd('50.00'), percent: '10' },
        { minSubtotal: usd('100.00'), percent: '20' },
      ],
    },
  };
  const oneItem = (price: string): CartItem[] => [{ sku: 'A', quantity: 1, unitPrice: usd(price) }];
  const run = (items: CartItem[], rules: PromoRule[] = [spendTiers]) => calculate(makeBaseInput({ items, rules }));

  it.each([
    ['50.00', '5.00'],
    ['99.99', '10.00'],
    ['100.00', '20.00'],
    ['250.00', '50.00'],
  ])('takes the highest tier reached off the whole amount at %s', (price, discount) => {
    expect(run(oneItem(price)).totalItemDiscount.amount).toBe(discount);
  });

  it('rejects the rule below the first tier, naming the spend needed, and claims no exclusivity', () => {
    const fallback: PromoRule = {
      id: 'FALLBACK', name: '5% off', priority: 6, stackable: true,
      effect: { type: 'PERCENT_OFF_ORDER', percent: '5' },
    };
    const result = run(oneItem('49.99'), [{ ...spendTiers, stackable: false }, fallback]);
    expect(result.appliedRuleIds).toEqual(['FALLBACK']);
    expect(result.rejectedPromos).toEqual([
      expect.objectContaining({
        ruleId: 'SPEND', reason: 'TIER_NOT_REACHED', detail: expect.stringContaining('50.00'),
      }),
    ]);
  });

  it('counts and discounts only the targeted items', () => {
    const items: CartItem[] = [
      { sku: 'BOOT', quantity: 1, unitPrice: usd('60.00'), category: 'shoes' },
      { sku: 'HAT', quantity: 1, unitPrice: usd('60.00'), category: 'hats' },
    ];
    const result = run(items, [{ ...spendTiers, appliesTo: { categories: ['shoes'] } }]);
    expect(result.lineItems.map((l) => l.totalDiscount.amount)).toEqual(['6.00', '0.00']);
  });

  it('picks the tier from prices before discounts, and takes the percentage off what is left', () => {
    const tenOff: PromoRule = {
      id: 'TEN-OFF', name: '$10 off', priority: 1, stackable: true,
      effect: { type: 'FIXED_OFF_ORDER', amount: usd('10.00') },
    };
    // $100 cart still earns 20%, off the remaining $90
    expect(run(oneItem('100.00'), [tenOff, spendTiers]).totalItemDiscount.amount).toBe('28.00');
  });

  it('rejects the rule when a tier is in another currency', () => {
    const effect: PromoRule['effect'] = {
      type: 'TIERED_SPEND', tiers: [{ minSubtotal: { amount: '1.00', currency: 'EUR' }, percent: '10' }],
    };
    expect(run(oneItem('100.00'), [{ ...spendTiers, effect }]).rejectedPromos).toEqual([
      expect.objectContaining({ ruleId: 'SPEND', reason: 'CURRENCY_MISMATCH' }),
    ]);
  });

  it.each<[string, { minSubtotal: ReturnType<typeof usd>; percent: string }[]]>([
    ['no tiers', []],
    ['thresholds out of order', [{ minSubtotal: usd('100'), percent: '20' }, { minSubtotal: usd('50'), percent: '10' }]],
    ['equal thresholds', [{ minSubtotal: usd('50'), percent: '10' }, { minSubtotal: usd('50.00'), percent: '20' }]],
    ['a percentage over 100', [{ minSubtotal: usd('50'), percent: '101' }]],
  ])('throws DomainValidationError for %s', (_label, tiers) => {
    const effect: PromoRule['effect'] = { type: 'TIERED_SPEND', tiers };
    expect(() => run(oneItem('100.00'), [{ ...spendTiers, effect }])).toThrow(DomainValidationError);
  });
});

describe('quantity price breaks', () => {
  const usd = (amount: string) => ({ amount, currency: 'USD' as const });
  const breaks = (tiers: QuantityTier[], extra: Partial<PromoRule> = {}): PromoRule => ({
    id: 'BULK', name: 'Bulk pricing', priority: 5, stackable: true,
    effect: { type: 'TIERED_QUANTITY', tiers }, ...extra,
  });
  const unitPrices = breaks([
    { minQuantity: 10, unitPrice: usd('8.00') },
    { minQuantity: 50, unitPrice: usd('6.50') },
  ]);
  const units = (quantity: number, price = '10.00', sku = 'A'): CartItem => ({ sku, quantity, unitPrice: usd(price) });
  const run = (items: CartItem[], rules: PromoRule[]) => calculate(makeBaseInput({ items, rules }));

  it.each([
    [10, '80.00'],
    [49, '392.00'],
    [50, '325.00'],
  ])('charges every one of %i units at the price of the highest tier reached', (quantity, total) => {
    expect(run([units(quantity)], [unitPrices]).finalSubtotal.amount).toBe(total);
  });

  it('takes a percentage off when the tier sets one', () => {
    const rule = breaks([{ minQuantity: 3, percent: '10' }, { minQuantity: 6, percent: '25' }]);
    expect(run([units(3)], [rule]).totalItemDiscount.amount).toBe('3.00');
    expect(run([units(6)], [rule]).totalItemDiscount.amount).toBe('15.00');
  });

  it('counts each SKU on its own', () => {
    const result = run([units(12), units(9, '10.00', 'B')], [unitPrices]);
    expect(result.lineItems.map((l) => l.totalDiscount.amount)).toEqual(['24.00', '0.00']);
  });

  it('rejects the rule when no SKU reaches the first tier', () => {
    const result = run([units(9), units(9, '10.00', 'B')], [unitPrices]);
    expect(result.rejectedPromos).toEqual([
      expect.objectContaining({
        ruleId: 'BULK', reason: 'TIER_NOT_REACHED', detail: expect.stringContaining('10'),
      }),
    ]);
  });

  it('never raises a price that is already lower than the tier price', () => {
    const result = run([units(10, '7.00')], [unitPrices]);
    expect(result.finalSubtotal.amount).toBe('70.00');
    expect(result.rejectedPromos).toEqual([
      expect.objectContaining({ ruleId: 'BULK', reason: 'ZERO_DISCOUNT' }),
    ]);
  });

  it('charges the exact tier total for sub-cent prices', () => {
    expect(run([units(333, '0.0333')], [breaks([{ minQuantity: 100, unitPrice: usd('0.0125') }])])
      .finalSubtotal.amount).toBe('4.16'); // 333 x 0.0125 = 4.1625
  });

  it.each([1, 9])('stacks to the same total whether a coupon runs before or after it (priority %i)', (priority) => {
    const coupon: PromoRule = {
      id: 'TEN', name: '10% off', priority, stackable: true, effect: { type: 'PERCENT_OFF_ORDER', percent: '10' },
    };
    expect(run([units(10)], [coupon, unitPrices]).finalSubtotal.amount).toBe('72.00');
  });

  it.each([1, 9])('charges the tier price only for units a BOGO did not make free (priority %i)', (priority) => {
    const bogo: PromoRule = {
      id: 'BOGO', name: 'Buy 9 get 1', priority, stackable: true,
      effect: { type: 'BOGO', buySku: 'A', buyQuantity: 9, getSku: 'A', getQuantity: 1 },
    };
    expect(run([units(10)], [bogo, unitPrices]).finalSubtotal.amount).toBe('72.00');
  });

  it('honors targeting', () => {
    const result = run([units(10), units(10, '10.00', 'B')], [{ ...unitPrices, excludes: { skus: ['A'] } }]);
    expect(result.lineItems.map((l) => l.totalDiscount.amount)).toEqual(['0.00', '20.00']);
  });

  it('rejects the rule when a tier price is in another currency', () => {
    const rule = breaks([{ minQuantity: 1, unitPrice: { amount: '1.00', currency: 'EUR' } }]);
    expect(run([units(10)], [rule]).rejectedPromos).toEqual([
      expect.objectContaining({ ruleId: 'BULK', reason: 'CURRENCY_MISMATCH' }),
    ]);
  });

  it.each<[string, unknown[]]>([
    ['no tiers', []],
    ['thresholds out of order', [{ minQuantity: 5, percent: '20' }, { minQuantity: 2, percent: '10' }]],
    ['equal thresholds', [{ minQuantity: 5, percent: '10' }, { minQuantity: 5, percent: '20' }]],
    ['a zero quantity', [{ minQuantity: 0, percent: '10' }]],
    ['a fractional quantity', [{ minQuantity: 1.5, percent: '10' }]],
    ['a percentage over 100', [{ minQuantity: 5, percent: '101' }]],
    ['neither a percentage nor a price', [{ minQuantity: 5 }]],
    ['both a percentage and a price', [{ minQuantity: 5, percent: '10', unitPrice: usd('1.00') }]],
  ])('throws DomainValidationError for %s', (_label, tiers) => {
    expect(() => run([units(10)], [breaks(tiers as QuantityTier[])])).toThrow(DomainValidationError);
  });
});

describe('fixed amount off SKUs', () => {
  const usd = (amount: string) => ({ amount, currency: 'USD' as const });
  const units = (sku: string, quantity: number, price = '10.00'): CartItem => ({
    sku, quantity, unitPrice: usd(price),
  });
  const off = (amount: string, targetSkus = ['A'], extra: { priority?: number; maxDiscount?: string } = {}): PromoRule => ({
    id: 'OFF', name: 'Off each', priority: extra.priority ?? 5, stackable: true,
    effect: {
      type: 'FIXED_OFF_SKU', targetSkus, amount: usd(amount),
      ...(extra.maxDiscount !== undefined ? { maxDiscount: usd(extra.maxDiscount) } : {}),
    },
  });
  const bogo = (priority: number, buyQuantity = 1): PromoRule => ({
    id: `BOGO-${priority}`, name: 'Buy some get 1', priority, stackable: true,
    effect: { type: 'BOGO', buySku: 'A', buyQuantity, getSku: 'A', getQuantity: 1 },
  });
  const run = (items: CartItem[], rules: PromoRule[]) => calculate(makeBaseInput({ items, rules }));
  const discounts = (items: CartItem[], rules: PromoRule[]) =>
    run(items, rules).lineItems.map((l) => l.totalDiscount.amount);

  it('takes the amount off every unit of each target SKU', () => {
    expect(discounts([units('A', 3), units('B', 2), units('C', 1)], [off('4.00', ['A', 'B'])]))
      .toEqual(['12.00', '8.00', '0.00']);
  });

  it('never takes more than an item costs, and does not move the excess to another item', () => {
    expect(discounts([units('A', 2, '3.00'), units('B', 1)], [off('5.00', ['A', 'B'])])).toEqual(['6.00', '5.00']);
  });

  it('caps the whole discount at maxDiscount', () => {
    expect(discounts([units('A', 2), units('B', 1)], [off('5.00', ['A', 'B'], { maxDiscount: '9.00' })]))
      .toEqual(['6.00', '3.00']);
  });

  it('takes the full amount off an already discounted price', () => {
    const coupon: PromoRule = {
      id: 'TEN', name: '10% off', priority: 1, stackable: true, effect: { type: 'PERCENT_OFF_ORDER', percent: '10' },
    };
    expect(run([units('A', 1)], [coupon, off('5.00')]).finalSubtotal.amount).toBe('4.00');
  });

  it.each([1, 9])('gives nothing on a unit that a BOGO makes free (BOGO priority %i)', (priority) => {
    expect(run([units('A', 2)], [bogo(priority), off('5.00')]).finalSubtotal.amount).toBe('5.00');
  });

  it('prices the units left for a second BOGO at the reduced price', () => {
    // 5 units: 2 paid + 1 free, then 1 paid + 1 free, all paid units at 5.00
    expect(run([units('A', 5)], [bogo(1, 2), off('5.00'), bogo(9)]).finalSubtotal.amount).toBe('15.00');
  });

  it('honors targeting', () => {
    expect(discounts([units('A', 1), units('B', 1)], [{ ...off('4.00', ['A', 'B']), excludes: { skus: ['A'] } }]))
      .toEqual(['0.00', '4.00']);
  });

  it.each([
    ['NO_ELIGIBLE_ITEMS', off('5.00', ['Z'])],
    ['ZERO_DISCOUNT', off('0.00')],
  ])('rejects with %s when there is nothing to give', (reason, rule) => {
    expect(run([units('A', 1)], [rule]).rejectedPromos).toEqual([
      expect.objectContaining({ ruleId: 'OFF', reason }),
    ]);
  });

  it.each<[string, { amount: Money; maxDiscount?: Money }]>([
    ['amount', { amount: { amount: '5.00', currency: 'EUR' } }],
    ['maxDiscount', { amount: usd('5.00'), maxDiscount: { amount: '5.00', currency: 'EUR' } }],
  ])('rejects the rule when %s is in another currency', (_label, fields) => {
    const rule: PromoRule = { ...off('5.00'), effect: { type: 'FIXED_OFF_SKU', targetSkus: ['A'], ...fields } };
    expect(run([units('A', 1)], [rule]).rejectedPromos).toEqual([
      expect.objectContaining({ ruleId: 'OFF', reason: 'CURRENCY_MISMATCH' }),
    ]);
  });

  it.each([
    ['amount', off('-1.00')],
    ['maxDiscount', off('1.00', ['A'], { maxDiscount: '-1.00' })],
  ])('throws DomainValidationError for a negative %s', (_label, rule) => {
    expect(() => run([units('A', 1)], [rule])).toThrow(DomainValidationError);
  });
});

describe('fixed-price bundles', () => {
  const usd = (amount: string) => ({ amount, currency: 'USD' as const });
  const units = (sku: string, quantity: number, price: string): CartItem => ({
    sku, quantity, unitPrice: usd(price),
  });
  const bundle = (
    price: string,
    items: { sku: string; quantity: number }[],
    extra: Partial<PromoRule> = {},
  ): PromoRule => ({
    id: 'BUNDLE', name: 'Bundle', priority: 5, stackable: true, ...extra,
    effect: { type: 'BUNDLE', items, price: usd(price) },
  });
  const one = (...skus: string[]) => skus.map((sku) => ({ sku, quantity: 1 }));
  const percentOff = (priority: number): PromoRule => ({
    id: 'TEN', name: '10% off', priority, stackable: true, effect: { type: 'PERCENT_OFF_ORDER', percent: '10' },
  });
  const cart = [units('A', 1, '25.00'), units('B', 1, '15.00'), units('C', 1, '10.00')];
  const run = (items: CartItem[], rules: PromoRule[], extra: Partial<PromoEvaluationInput> = {}) =>
    calculate(makeBaseInput({ items, rules, ...extra }));

  it('sells three items for one price, spreading the saving by value', () => {
    const result = run(cart, [bundle('40.00', one('A', 'B', 'C'))]);
    expect(result.finalSubtotal.amount).toBe('40.00');
    expect(result.lineItems.map((l) => l.totalDiscount.amount)).toEqual(['5.00', '3.00', '2.00']);
    expect(result.appliedRuleIds).toEqual(['BUNDLE']);
  });

  it('prices every complete set and leaves the other units at full price', () => {
    const items = [units('A', 5, '10.00'), units('B', 2, '20.00')];
    // Two sets of 2x A + 1x B at 30.00, plus one A at 10.00
    expect(run(items, [bundle('30.00', [{ sku: 'A', quantity: 2 }, { sku: 'B', quantity: 1 }])]).finalSubtotal.amount)
      .toBe('70.00');
  });

  it('works for several units of one SKU', () => {
    expect(run([units('A', 7, '10.00')], [bundle('25.00', [{ sku: 'A', quantity: 3 }])]).finalSubtotal.amount)
      .toBe('60.00');
  });

  it('hits the bundle price exactly when the saving does not split evenly', () => {
    const items = [units('A', 1, '9.99'), units('B', 1, '9.99'), units('C', 1, '9.99')];
    expect(run(items, [bundle('19.99', one('A', 'B', 'C'))]).finalSubtotal.amount).toBe('19.99');
  });

  it('gives free items for a zero price', () => {
    expect(run(cart, [bundle('0.00', one('A', 'B'))]).finalSubtotal.amount).toBe('10.00');
  });

  it.each([
    ['an item is missing', one('A', 'Z')],
    ['too few units are in the cart', [{ sku: 'A', quantity: 2 }]],
  ])('rejects with NO_ELIGIBLE_ITEMS when %s', (_label, items) => {
    expect(run(cart, [bundle('1.00', items)]).rejectedPromos).toEqual([
      expect.objectContaining({ ruleId: 'BUNDLE', reason: 'NO_ELIGIBLE_ITEMS' }),
    ]);
  });

  it('rejects with NO_ELIGIBLE_ITEMS when a bundled item is excluded', () => {
    const rule = bundle('40.00', one('A', 'B', 'C'), { excludes: { skus: ['B'] } });
    expect(run(cart, [rule]).rejectedPromos).toEqual([
      expect.objectContaining({ ruleId: 'BUNDLE', reason: 'NO_ELIGIBLE_ITEMS' }),
    ]);
  });

  it.each(['50.00', '60.00'])('never raises the price (bundle at %s)', (price) => {
    const result = run(cart, [bundle(price, one('A', 'B', 'C'))]);
    expect(result.finalSubtotal.amount).toBe('50.00');
    expect(result.rejectedPromos).toEqual([
      expect.objectContaining({ ruleId: 'BUNDLE', reason: 'ZERO_DISCOUNT' }),
    ]);
  });

  it.each([1, 9])('stacks to the same total whether a coupon runs before or after it (priority %i)', (priority) => {
    expect(run(cart, [percentOff(priority), bundle('40.00', one('A', 'B', 'C'))]).finalSubtotal.amount).toBe('36.00');
  });

  it.each([1, 9])('never puts a unit in both a bundle and a BOGO (BOGO priority %i)', (priority) => {
    const bogo: PromoRule = {
      id: 'BOGO', name: 'Buy A get B', priority, stackable: true,
      effect: { type: 'BOGO', buySku: 'A', buyQuantity: 1, getSku: 'B', getQuantity: 1 },
    };
    const result = run(cart, [bogo, bundle('40.00', one('A', 'B', 'C'))]);
    expect(result.appliedRuleIds).toEqual([priority === 1 ? 'BOGO' : 'BUNDLE']);
  });

  it('leaves unused units for a second bundle', () => {
    const items = [units('A', 3, '10.00'), units('B', 1, '10.00')];
    const pair = bundle('15.00', one('A', 'B'), { id: 'PAIR', priority: 1 });
    expect(run(items, [pair, bundle('12.00', [{ sku: 'A', quantity: 2 }])]).finalSubtotal.amount).toBe('27.00');
  });

  it('gives shared units to the bundle that saves more under BEST_DEAL', () => {
    const small = bundle('38.00', one('A', 'B'), { id: 'SMALL', priority: 1 });
    const large = bundle('40.00', one('A', 'B', 'C'), { id: 'LARGE' });
    expect(run(cart, [small, large]).appliedRuleIds).toEqual(['SMALL']);
    expect(run(cart, [small, large], { selection: 'BEST_DEAL' }).appliedRuleIds).toEqual(['LARGE']);
  });

  it('rejects the rule when the price is in another currency', () => {
    const rule: PromoRule = {
      ...bundle('1.00', one('A')),
      effect: { type: 'BUNDLE', items: one('A'), price: { amount: '1.00', currency: 'EUR' } },
    };
    expect(run(cart, [rule]).rejectedPromos).toEqual([
      expect.objectContaining({ ruleId: 'BUNDLE', reason: 'CURRENCY_MISMATCH' }),
    ]);
  });

  it.each([
    ['no items', bundle('1.00', [])],
    ['a repeated SKU', bundle('1.00', one('A', 'A'))],
    ['a zero quantity', bundle('1.00', [{ sku: 'A', quantity: 0 }])],
    ['a fractional quantity', bundle('1.00', [{ sku: 'A', quantity: 1.5 }])],
    ['a negative price', bundle('-1.00', one('A'))],
  ])('throws DomainValidationError for %s', (_label, rule) => {
    expect(() => run(cart, [rule])).toThrow(DomainValidationError);
  });
});

describe('any items for one price', () => {
  const usd = (amount: string) => ({ amount, currency: 'USD' as const });
  const shirt = (sku: string, price: string, quantity = 1, extra: Partial<CartItem> = {}): CartItem => ({
    sku, quantity, unitPrice: usd(price), category: 'shirts', ...extra,
  });
  type AnyBundle = Extract<PromoRule['effect'], { type: 'BUNDLE_ANY' }>;
  const anyShirts = (effect: Partial<AnyBundle> = {}, extra: Partial<PromoRule> = {}): PromoRule => ({
    id: 'SHIRTS', name: 'Any 3 shirts for $40', priority: 5, stackable: true,
    appliesTo: { categories: ['shirts'] },
    effect: { type: 'BUNDLE_ANY', quantity: 3, price: usd('40.00'), ...effect },
    ...extra,
  });
  const run = (items: CartItem[], rules: PromoRule[], overrides: Partial<PromoEvaluationInput> = {}) =>
    calculate(makeBaseInput({ items, rules, ...overrides }));
  const discounts = (result: ReturnType<typeof calculate>) =>
    Object.fromEntries(
      result.lineItems.filter((l) => l.totalDiscount.amount !== '0.00').map((l) => [l.lineId, l.totalDiscount.amount]),
    );
  const four = [shirt('A', '20.00'), shirt('B', '18.00'), shirt('C', '15.00'), shirt('D', '12.00')];

  it('bundles the dearest shirts, and ignores other categories', () => {
    const socks: CartItem = { sku: 'SOCKS', quantity: 3, unitPrice: usd('50.00'), category: 'socks' };
    const result = run([...four, socks], [anyShirts()]);
    // 20 + 18 + 15 = 53.00 for 40.00
    expect(result.totalItemDiscount.amount).toBe('13.00');
    expect(discounts(result)).toEqual({ A: '4.91', B: '4.41', C: '3.68' });
  });

  it('covers the whole cart without appliesTo', () => {
    const { appliesTo: _appliesTo, ...rule } = anyShirts();
    const items = [shirt('A', '30.00'), shirt('B', '20.00'), shirt('MUG', '10.00', 1, { category: 'mugs' })];
    expect(run(items, [rule]).finalSubtotal.amount).toBe('40.00');
  });

  it('sells several bundles, up to maxPerOrder', () => {
    const items = [shirt('A', '20.00', 4), shirt('B', '16.00', 3)]; // 7 units, 2 bundles
    expect(run(items, [anyShirts()]).totalItemDiscount.amount).toBe('32.00');
    expect(discounts(run(items, [anyShirts({ maxPerOrder: 1 })]))).toEqual({ A: '20.00' });
  });

  it('stops before a bundle that costs more than its items', () => {
    const items = [shirt('A', '20.00', 3), shirt('B', '10.00', 3)];
    expect(discounts(run(items, [anyShirts()]))).toEqual({ A: '20.00' });
  });

  it('is rejected when there are too few items, or none that a bundle makes cheaper', () => {
    const reasons = (items: CartItem[]) => run(items, [anyShirts()]).rejectedPromos.map(({ reason }) => reason);
    expect(reasons(four.slice(0, 2))).toEqual(['NO_ELIGIBLE_ITEMS']);
    expect(reasons([])).toEqual(['NO_ELIGIBLE_ITEMS']);
    expect(reasons([shirt('A', '10.00', 6)])).toEqual(['ZERO_DISCOUNT']);
  });

  it('does not count a gift at 0.00', () => {
    const items = [shirt('A', '30.00', 2), shirt('A', '0.00', 1, { lineId: 'gift' })];
    expect(run(items, [anyShirts()]).rejectedPromos[0]?.reason).toBe('NO_ELIGIBLE_ITEMS');
  });

  it('is worth the same before and after a percentage off', () => {
    const ten = (priority: number): PromoRule => ({
      id: 'TEN', name: '10% off', priority, stackable: true, effect: { type: 'PERCENT_OFF_ORDER', percent: '10' },
    });
    const items = four.slice(0, 3);
    expect(run(items, [anyShirts(), ten(1)]).finalSubtotal.amount).toBe('36.00');
    expect(run(items, [anyShirts(), ten(9)]).finalSubtotal.amount).toBe('36.00');
  });

  it('leaves used units out of later offers, and the other way round', () => {
    const bogo = (priority: number): PromoRule => ({
      id: 'BOGO', name: 'BOGO', priority, stackable: true, effect: { type: 'BOGO_ANY', buyQuantity: 1, getQuantity: 1 },
    });
    // The bundle takes A, B, and C, so the BOGO is left with one unit
    expect(run(four, [anyShirts(), bogo(9)]).appliedRuleIds).toEqual(['SHIRTS']);
    expect(run(four, [anyShirts(), bogo(1)]).appliedRuleIds).toEqual(['BOGO']);
  });

  it('competes with other offers on the same items in a best deal', () => {
    const half: PromoRule = {
      id: 'HALF', name: 'BOGO', priority: 1, stackable: true, effect: { type: 'BOGO_ANY', buyQuantity: 1, getQuantity: 1, maxPerOrder: 1 },
    };
    // The BOGO frees D for 12.00, and the bundle saves 13.00
    expect(run(four, [half, anyShirts()], { selection: 'BEST_DEAL' }).appliedRuleIds).toEqual(['SHIRTS']);
  });

  it('is rejected for a price in another currency', () => {
    const rule = anyShirts({ price: { amount: '40.00', currency: 'EUR' } });
    expect(run(four, [rule]).rejectedPromos[0]?.reason).toBe('CURRENCY_MISMATCH');
  });

  it('refuses invalid settings', () => {
    for (const effect of [{ quantity: 0 }, { quantity: 1.5 }, { maxPerOrder: 0 }, { price: usd('-1.00') }]) {
      expect(() => run(four, [anyShirts(effect)])).toThrow(DomainValidationError);
    }
  });
});

describe('BOGO across a category', () => {
  const usd = (amount: string) => ({ amount, currency: 'USD' as const });
  const shoe = (sku: string, price: string, quantity = 1, tags: string[] = []): CartItem => ({
    sku, quantity, unitPrice: usd(price), category: 'shoes', tags,
  });
  type AnyBogo = Extract<PromoRule['effect'], { type: 'BOGO_ANY' }>;
  const anyShoes = (effect: Partial<AnyBogo> = {}, extra: Partial<PromoRule> = {}): PromoRule => ({
    id: 'SHOES', name: 'Buy any 2 shoes, get 1 free', priority: 5, stackable: true,
    appliesTo: { categories: ['shoes'] },
    effect: { type: 'BOGO_ANY', buyQuantity: 2, getQuantity: 1, ...effect },
    ...extra,
  });
  const run = (items: CartItem[], rules: PromoRule[], overrides: Partial<PromoEvaluationInput> = {}) =>
    calculate(makeBaseInput({ items, rules, ...overrides }));
  const discounts = (result: ReturnType<typeof calculate>) =>
    Object.fromEntries(
      result.lineItems.filter((l) => l.totalDiscount.amount !== '0.00').map((l) => [l.sku, l.totalDiscount.amount]),
    );

  it('makes the cheapest of three different shoes free and ignores other categories', () => {
    const socks: CartItem = { sku: 'SOCKS', quantity: 5, unitPrice: usd('3.00'), category: 'socks' };
    const result = run([shoe('A', '80.00'), shoe('B', '50.00'), shoe('C', '60.00'), socks], [anyShoes()]);
    expect(discounts(result)).toEqual({ B: '50.00' });
  });

  it('gives one free unit per complete set, always the cheapest units in the cart', () => {
    const result = run([shoe('A', '90.00', 4), shoe('B', '20.00'), shoe('C', '30.00', 2)], [anyShoes()]);
    expect(discounts(result)).toEqual({ B: '20.00', C: '30.00' }); // 7 units, 2 sets
  });

  it('stops at maxPerOrder', () => {
    const items = [shoe('A', '90.00', 8), shoe('B', '10.00', 4)]; // 12 units, 4 sets
    expect(discounts(run(items, [anyShoes()]))).toEqual({ B: '40.00' });
    expect(discounts(run(items, [anyShoes({ maxPerOrder: 2 })]))).toEqual({ B: '20.00' });
  });

  it('counts maxPerOrder in uses of the offer, not free units', () => {
    const effect = { buyQuantity: 1, getQuantity: 2, maxPerOrder: 1 };
    expect(discounts(run([shoe('A', '10.00', 9)], [anyShoes(effect)]))).toEqual({ A: '20.00' });
  });

  it('supports a partial discount', () => {
    const result = run([shoe('A', '80.00', 2), shoe('B', '50.00')], [anyShoes({ discountPercent: '50' })]);
    expect(discounts(result)).toEqual({ B: '25.00' });
  });

  it('is rejected when there is no complete set', () => {
    expect(run([shoe('A', '80.00'), shoe('B', '50.00')], [anyShoes()]).rejectedPromos).toEqual([
      expect.objectContaining({ ruleId: 'SHOES', reason: 'NO_ELIGIBLE_ITEMS' }),
    ]);
  });

  it('counts neither excluded items nor items listed at 0.00', () => {
    const rule = anyShoes({}, { excludes: { tags: ['clearance'] } });
    const pair = [shoe('A', '80.00'), shoe('B', '50.00')];
    expect(discounts(run([...pair, shoe('SALE', '5.00', 1, ['clearance'])], [rule]))).toEqual({});
    expect(discounts(run([...pair, shoe('GIFT', '0.00')], [rule]))).toEqual({});
    expect(discounts(run([...pair, shoe('GIFT', '0.00'), shoe('C', '60.00')], [rule]))).toEqual({ B: '50.00' });
  });

  it.each([1, 9])('charges the same whether a percentage off runs before or after (priority %i)', (priority) => {
    // 90% off makes A the cheapest to pay for, but B has the lowest list price
    const sale: PromoRule = {
      id: 'SALE', name: '90% off A', priority, stackable: true,
      effect: { type: 'PERCENT_OFF_SKU', targetSkus: ['A'], percent: '90' },
    };
    const result = run([shoe('A', '100.00'), shoe('B', '50.00'), shoe('C', '70.00')], [sale, anyShoes()]);
    expect(discounts(result)).toEqual({ A: '90.00', B: '50.00' });
  });

  it('takes the free unit off at its already discounted price', () => {
    const half: PromoRule = {
      id: 'HALF', name: '50% off', priority: 1, stackable: true,
      effect: { type: 'PERCENT_OFF_ORDER', percent: '50' },
    };
    expect(run([shoe('A', '10.00', 3)], [half, anyShoes()]).finalSubtotal.amount).toBe('10.00');
  });

  it('uses up buy units as well as free ones, and leaves the dearest for later offers', () => {
    const pairOfA: PromoRule = {
      id: 'PAIR', name: 'Buy A get A', priority: 9, stackable: true,
      effect: { type: 'BOGO', buySku: 'A', buyQuantity: 1, getSku: 'A', getQuantity: 1 },
    };
    // One use takes the three B units and leaves both A units
    const spare = run([shoe('A', '90.00', 2), shoe('B', '10.00', 3)], [anyShoes(), pairOfA]);
    expect(discounts(spare)).toEqual({ A: '90.00', B: '10.00' });
    // Here it needs one A as a buy unit, so PAIR has only one left
    const short = run([shoe('A', '90.00', 2), shoe('B', '10.00', 2)], [anyShoes(), pairOfA]);
    expect(short.appliedRuleIds).toEqual(['SHOES']);
    expect(discounts(short)).toEqual({ B: '10.00' });
  });

  it('gives nothing more to a unit it already made free', () => {
    const fiveOff: PromoRule = {
      id: 'FIVE', name: '$5 off each A', priority: 9, stackable: true,
      effect: { type: 'FIXED_OFF_SKU', targetSkus: ['A'], amount: usd('5.00') },
    };
    expect(discounts(run([shoe('A', '20.00', 3)], [anyShoes(), fiveOff]))).toEqual({ A: '30.00' });
  });

  it('gives shared units to the better offer under BEST_DEAL', () => {
    const items = [shoe('A', '90.00', 2), shoe('B', '10.00')];
    const pairOfA: PromoRule = {
      id: 'PAIR', name: 'Buy A get A', priority: 9, stackable: true,
      effect: { type: 'BOGO', buySku: 'A', buyQuantity: 1, getSku: 'A', getQuantity: 1 },
    };
    expect(run(items, [anyShoes(), pairOfA]).appliedRuleIds).toEqual(['SHOES']);
    const best = run(items, [anyShoes(), pairOfA], { selection: 'BEST_DEAL' });
    expect(best.appliedRuleIds).toEqual(['PAIR']);
    expect(best.rejectedPromos).toEqual([
      expect.objectContaining({ ruleId: 'SHOES', reason: 'EXCLUSIVITY_CONFLICT', conflictingRuleId: 'PAIR' }),
    ]);
  });

  it.each([
    ['a zero buyQuantity', { buyQuantity: 0 }],
    ['a fractional getQuantity', { getQuantity: 1.5 }],
    ['a zero maxPerOrder', { maxPerOrder: 0 }],
    ['a discount over 100%', { discountPercent: '101' }],
  ])('throws DomainValidationError for %s', (_label, effect) => {
    expect(() => run([shoe('A', '10.00', 3)], [anyShoes(effect)])).toThrow(DomainValidationError);
  });
});

describe('customer conditions', () => {
  function evaluate(customerConditions: CustomerConditions, customer?: CustomerDetails) {
    return calculate(
      makeBaseInput({
        ...(customer !== undefined ? { customer } : {}),
        rules: [
          {
            id: 'MEMBERS',
            name: '10% off',
            priority: 1,
            stackable: true,
            customerConditions,
            effect: { type: 'PERCENT_OFF_ORDER', percent: '10' },
          },
        ],
      }),
    );
  }

  it.each<[string, CustomerConditions, CustomerDetails]>([
    ['a first order', { firstOrderOnly: true }, { isFirstOrder: true }],
    ['any one of the listed segments', { segments: ['vip', 'staff'] }, { segments: ['news', 'staff'] }],
    ['any one of the listed loyalty tiers', { loyaltyTiers: ['gold', 'platinum'] }, { loyaltyTier: 'gold' }],
    [
      'every kind of condition together',
      { firstOrderOnly: true, segments: ['vip'], loyaltyTiers: ['gold'] },
      { isFirstOrder: true, segments: ['vip'], loyaltyTier: 'gold' },
    ],
  ])('applies the rule for %s', (_label, conditions, customer) => {
    const result = evaluate(conditions, customer);
    expect(result.appliedRuleIds).toEqual(['MEMBERS']);
    expect(result.totalItemDiscount.amount).toBe('3.00');
  });

  it.each<[string, CustomerConditions, CustomerDetails | undefined, string]>([
    ['a repeat order', { firstOrderOnly: true }, { isFirstOrder: false }, 'first order'],
    ['no matching segment', { segments: ['vip'] }, { segments: ['news'] }, 'segments [vip]'],
    ['another loyalty tier', { loyaltyTiers: ['gold'] }, { loyaltyTier: 'silver' }, 'loyalty tiers [gold]'],
    ['a value that differs only in case', { loyaltyTiers: ['gold'] }, { loyaltyTier: 'Gold' }, 'loyalty tiers [gold]'],
    ['no customer details', { firstOrderOnly: true }, undefined, 'first order'],
    ['details that leave out the one needed', { loyaltyTiers: ['gold'] }, { isFirstOrder: true }, 'loyalty tiers [gold]'],
    [
      'only some of the conditions met',
      { segments: ['vip'], loyaltyTiers: ['gold'] },
      { segments: ['vip'], loyaltyTier: 'silver' },
      'loyalty tiers [gold]',
    ],
  ])('rejects the rule for %s, naming the unmet condition', (_label, conditions, customer, condition) => {
    const result = evaluate(conditions, customer);
    expect(result.appliedRuleIds).toEqual([]);
    expect(result.rejectedPromos).toEqual([
      {
        ruleId: 'MEMBERS',
        reason: 'CUSTOMER_NOT_ELIGIBLE',
        detail: expect.stringContaining(condition),
      },
    ]);
  });

  it.each(['PRIORITY', 'BEST_DEAL'] as const)(
    'never lets a rule the customer cannot use block another one (%s)',
    (selection) => {
      const result = calculate(
        makeBaseInput({
          selection,
          customer: { loyaltyTier: 'silver' },
          rules: [
            {
              id: 'GOLD-50',
              name: '50% off for gold',
              priority: 1,
              stackable: false,
              customerConditions: { loyaltyTiers: ['gold'] },
              effect: { type: 'PERCENT_OFF_ORDER', percent: '50' },
            },
            {
              id: 'ALL-10',
              name: '10% off',
              priority: 2,
              stackable: true,
              effect: { type: 'PERCENT_OFF_ORDER', percent: '10' },
            },
          ],
        }),
      );
      expect(result.appliedRuleIds).toEqual(['ALL-10']);
    },
  );

  it('covers the customer details in evaluationId, whatever the segment order', () => {
    const id = (customer?: CustomerDetails) =>
      calculate(makeBaseInput(customer !== undefined ? { customer } : {})).evaluationId;

    expect(id({ segments: ['a', 'b'] })).toBe(id({ segments: ['b', 'a', 'b'] }));
    expect(id({ segments: ['a'] })).not.toBe(id({ segments: ['b'] }));
    expect(id({ loyaltyTier: 'gold' })).not.toBe(id());
    expect(id({ isFirstOrder: false })).not.toBe(id({ isFirstOrder: true }));
    // Nothing known about the customer is the same as sending no customer
    expect(id({ segments: [] })).toBe(id());
  });

  it.each<[string, CustomerConditions]>([
    ['no conditions', {}],
    ['only empty lists', { segments: [], loyaltyTiers: [] }],
    ['an empty list next to another condition', { firstOrderOnly: true, segments: [] }],
    ['a blank value', { segments: [' '] }],
  ])('refuses %s', (_label, conditions) => {
    expect(() => evaluate(conditions, { isFirstOrder: true })).toThrow(DomainValidationError);
  });

  it('applies the same customer to both rule sets of a diff', () => {
    const rule = (id: string, loyaltyTier: string): PromoRule => ({
      id,
      name: id,
      priority: 1,
      stackable: true,
      customerConditions: { loyaltyTiers: [loyaltyTier] },
      effect: { type: 'PERCENT_OFF_ORDER', percent: '10' },
    });
    const { rules: _rules, ...base } = makeBaseInput({ customer: { loyaltyTier: 'gold' } });
    const result = diff(base, [rule('SILVER', 'silver')], [rule('GOLD', 'gold')]);
    expect(result.addedRuleIds).toEqual(['GOLD']);
    expect(result.legacyResult.appliedRuleIds).toEqual([]);
  });
});

describe('partial shipping discounts', () => {
  const usd = (amount: string): Money => ({ amount, currency: 'USD' });
  const off = (amount: string): PromoRule['effect'] => ({ type: 'FIXED_OFF_SHIPPING', amount: usd(amount) });
  const percentOff = (percent: string, maxDiscount?: string): PromoRule['effect'] => ({
    type: 'PERCENT_OFF_SHIPPING',
    percent,
    ...(maxDiscount !== undefined ? { maxDiscount: usd(maxDiscount) } : {}),
  });
  const rule = (id: string, priority: number, effect: PromoRule['effect'], extra: Partial<PromoRule> = {}): PromoRule => ({
    id, name: id, priority, stackable: true, effect, ...extra,
  });
  const run = (rules: PromoRule[], shipping = '10.00', overrides: Partial<PromoEvaluationInput> = {}) =>
    calculate(makeBaseInput({ shippingCost: usd(shipping), rules, ...overrides }));

  it.each<[string, PromoRule['effect'], string, string, string]>([
    ['an amount', off('5.00'), '12.00', '5.00', '7.00'],
    ['no more than the shipping cost', off('5.00'), '3.50', '3.50', '0.00'],
    ['a percentage', percentOff('50'), '9.99', '5.00', '4.99'],
    ['a percentage up to its cap', percentOff('50', '4.00'), '20.00', '4.00', '16.00'],
    ['a percentage below its cap', percentOff('50', '4.00'), '6.00', '3.00', '3.00'],
  ])('takes %s off shipping only', (_label, effect, shipping, discount, finalShipping) => {
    const result = run([rule('SHIP', 1, effect)], shipping);
    expect(result.appliedRuleIds).toEqual(['SHIP']);
    expect(result.shippingDiscount.amount).toBe(discount);
    expect(result.finalShipping.amount).toBe(finalShipping);
    expect(result.totalItemDiscount.amount).toBe('0.00');
    expect(result.totalDiscount.amount).toBe(discount);
    expect(result.grandTotal.amount).toBe(new Decimal('30.00').plus(finalShipping).toFixed(2));
    expect(result.auditTrail).toContainEqual(
      expect.objectContaining({ stage: 'PRORATION_APPLY', action: 'APPLY', discountAmount: usd(discount) }),
    );
  });

  it.each([
    ['$5 off first', 1, 2, '2.50'],
    ['50% off first', 2, 1, '0.00'],
  ])('stacks on what is left to pay, with %s', (_label, fixedPriority, percentPriority, finalShipping) => {
    const result = run([
      rule('FIVE', fixedPriority, off('5.00')),
      rule('HALF', percentPriority, percentOff('50')),
    ]);
    expect(result.finalShipping.amount).toBe(finalShipping);
  });

  it('lets free shipping cover the rest', () => {
    const result = run([rule('FIVE', 1, off('5.00')), rule('FREE', 2, { type: 'FREE_SHIPPING' })]);
    expect(result.appliedRuleIds).toEqual(['FIVE', 'FREE']);
    expect(result.shippingDiscount.amount).toBe('10.00');
  });

  it.each<[string, PromoRule['effect'], string]>([
    ['shipping is already free', off('5.00'), '0.00'],
    ['the amount is zero', off('0.00'), '10.00'],
    ['the percentage is zero', percentOff('0'), '10.00'],
    ['the cap is zero', percentOff('50', '0.00'), '10.00'],
  ])('is rejected and blocks nothing when %s', (_label, effect, shipping) => {
    const result = run(
      [rule('SHIP', 1, effect, { stackable: false }), rule('TEN', 2, { type: 'PERCENT_OFF_ORDER', percent: '10' })],
      shipping,
    );
    expect(result.appliedRuleIds).toEqual(['TEN']);
    expect(result.rejectedPromos).toEqual([
      expect.objectContaining({ ruleId: 'SHIP', reason: 'ZERO_DISCOUNT' }),
    ]);
  });

  it('applies only when the cart holds a targeted item', () => {
    const hit = run([rule('SHIP', 1, off('5.00'), { appliesTo: { skus: ['SKU-A'] } })]);
    expect(hit.finalShipping.amount).toBe('5.00');
    const miss = run([rule('SHIP', 1, off('5.00'), { appliesTo: { skus: ['OTHER'] } })]);
    expect(miss.rejectedPromos).toEqual([
      expect.objectContaining({ ruleId: 'SHIP', reason: 'NO_ELIGIBLE_ITEMS' }),
    ]);
  });

  it.each<[string, PromoRule['effect']]>([
    ['amount', { type: 'FIXED_OFF_SHIPPING', amount: { amount: '5.00', currency: 'EUR' } }],
    ['cap', { type: 'PERCENT_OFF_SHIPPING', percent: '50', maxDiscount: { amount: '5.00', currency: 'EUR' } }],
  ])('rejects an %s in another currency', (_label, effect) => {
    expect(run([rule('SHIP', 1, effect)]).rejectedPromos).toEqual([
      expect.objectContaining({
        ruleId: 'SHIP', reason: 'CURRENCY_MISMATCH', detail: expect.stringContaining('EUR'),
      }),
    ]);
  });

  it.each<[string, PromoRule['effect']]>([
    ['a negative amount', off('-5.00')],
    ['a percentage over 100', percentOff('101')],
    ['a negative cap', percentOff('50', '-1.00')],
  ])('refuses %s', (_label, effect) => {
    expect(() => run([rule('SHIP', 1, effect)])).toThrow(DomainValidationError);
  });

  it('is compared by its real saving under BEST_DEAL', () => {
    const rules = [
      rule('FIVE', 1, off('5.00'), { exclusivityGroup: 'G' }),
      rule('HALF', 2, percentOff('50'), { exclusivityGroup: 'G' }),
    ];
    const chosen = (shipping: string) => run(rules, shipping, { selection: 'BEST_DEAL' }).appliedRuleIds;
    expect(chosen('8.00')).toEqual(['FIVE']);
    expect(chosen('20.00')).toEqual(['HALF']);
  });
});

describe('free gifts', () => {
  const usd = (amount: string): Money => ({ amount, currency: 'USD' });
  const gift = (id: string, priority: number, sku: string, extra: Partial<PromoRule> = {}, value?: string): PromoRule => ({
    id, name: id, priority, stackable: true, ...extra,
    effect: { type: 'FREE_GIFT', sku, quantity: 1, ...(value !== undefined ? { value: usd(value) } : {}) },
  });
  const percentOff = (id: string, priority: number, percent: string, extra: Partial<PromoRule> = {}): PromoRule => ({
    id, name: id, priority, stackable: true, effect: { type: 'PERCENT_OFF_ORDER', percent }, ...extra,
  });
  const cart = (amount: string): CartItem[] => [
    { sku: 'BAG', quantity: 1, unitPrice: usd(amount), category: 'bags' },
  ];
  const run = (rules: PromoRule[], items = cart('80.00'), overrides: Partial<PromoEvaluationInput> = {}) =>
    calculate(makeBaseInput({ items, rules, ...overrides }));
  const spend75 = { minSubtotal: usd('75.00') };

  it('returns the gift as an earned item and leaves the totals and lines alone', () => {
    const result = run([gift('TOTE-75', 1, 'TOTE', spend75, '25.00')]);
    expect(result.earnedGifts).toEqual([{ ruleId: 'TOTE-75', sku: 'TOTE', quantity: 1 }]);
    expect(result.appliedRuleIds).toEqual(['TOTE-75']);
    expect(result.totalDiscount.amount).toBe('0.00');
    expect(result.grandTotal.amount).toBe('90.00');
    expect(result.lineItems.map(({ sku }) => sku)).toEqual(['BAG']);
    expect(result.auditTrail).toContainEqual(
      expect.objectContaining({ stage: 'PRORATION_APPLY', ruleId: 'TOTE-75', action: 'APPLY' }),
    );
  });

  it('earns nothing below the spend, and reports no gifts', () => {
    const result = run([gift('TOTE-75', 1, 'TOTE', spend75)], cart('74.99'));
    expect(result.earnedGifts).toEqual([]);
    expect(result.rejectedPromos[0]?.reason).toBe('MIN_SUBTOTAL_NOT_MET');
  });

  it('counts the spend before discounts', () => {
    const result = run([percentOff('HALF', 1, '50'), gift('TOTE-75', 2, 'TOTE', spend75)]);
    expect(result.appliedRuleIds).toEqual(['HALF', 'TOTE-75']);
    expect(result.earnedGifts).toHaveLength(1);
  });

  it('lists the gifts of several rules in priority order', () => {
    const result = run([gift('B', 2, 'MUG'), gift('A', 1, 'TOTE')]);
    expect(result.earnedGifts.map(({ sku }) => sku)).toEqual(['TOTE', 'MUG']);
  });

  it('gives only the best gift reached when rules share a group', () => {
    const rules = [
      gift('OVER-150', 1, 'JACKET', { minSubtotal: usd('150.00'), exclusivityGroup: 'GIFT' }),
      gift('OVER-75', 2, 'TOTE', { ...spend75, exclusivityGroup: 'GIFT' }),
    ];
    expect(run(rules, cart('80.00')).earnedGifts.map(({ sku }) => sku)).toEqual(['TOTE']);
    expect(run(rules, cart('200.00')).earnedGifts.map(({ sku }) => sku)).toEqual(['JACKET']);
  });

  it('blocks later rules when it does not stack', () => {
    const result = run([gift('SOLO', 1, 'TOTE', { stackable: false }), percentOff('TEN', 2, '10')]);
    expect(result.appliedRuleIds).toEqual(['SOLO']);
  });

  it.each<[string, CartItem[], Partial<PromoRule>]>([
    ['an empty cart', [], {}],
    ['a cart that holds only the gift at 0.00', [{ sku: 'TOTE', quantity: 1, unitPrice: usd('0.00') }], {}],
    ['a cart without a targeted item', cart('80.00'), { appliesTo: { categories: ['shoes'] } }],
  ])('earns nothing for %s', (_label, items, extra) => {
    const result = run([gift('G', 1, 'TOTE', extra)], items);
    expect(result.earnedGifts).toEqual([]);
    expect(result.appliedRuleIds).toEqual([]);
    expect(result.rejectedPromos[0]?.reason).toBe('NO_ELIGIBLE_ITEMS');
  });

  it('stays earned when the caller sends the gift back at 0.00', () => {
    const items: CartItem[] = [...cart('80.00'), { sku: 'TOTE', quantity: 1, unitPrice: usd('0.00') }];
    const result = run([gift('TOTE-75', 1, 'TOTE', spend75)], items);
    expect(result.earnedGifts).toEqual([{ ruleId: 'TOTE-75', sku: 'TOTE', quantity: 1 }]);
    expect(result.grandTotal.amount).toBe('90.00');
  });

  it('rejects a stated value in another currency', () => {
    const rule = gift('G', 1, 'TOTE');
    const result = run([
      { ...rule, effect: { type: 'FREE_GIFT', sku: 'TOTE', quantity: 1, value: { amount: '25.00', currency: 'EUR' } } },
    ]);
    expect(result.rejectedPromos[0]).toMatchObject({
      reason: 'CURRENCY_MISMATCH', detail: expect.stringContaining('gift value currency EUR'),
    });
  });

  it.each<[string, Partial<Extract<PromoRule['effect'], { type: 'FREE_GIFT' }>>]>([
    ['a blank SKU', { sku: ' ' }],
    ['a zero quantity', { quantity: 0 }],
    ['a fractional quantity', { quantity: 1.5 }],
    ['a negative value', { value: usd('-1.00') }],
  ])('refuses %s', (_label, change) => {
    const effect = { type: 'FREE_GIFT' as const, sku: 'TOTE', quantity: 1, ...change };
    expect(() => run([{ ...gift('G', 1, 'TOTE'), effect }])).toThrow(DomainValidationError);
  });

  describe('with BEST_DEAL', () => {
    const G = { exclusivityGroup: 'G' };
    const best = (rules: PromoRule[]) => run(rules, cart('80.00'), { selection: 'BEST_DEAL' });

    it('weighs the stated value against a discount, without adding it to the savings', () => {
      const tenOff = percentOff('TEN', 1, '10', G); // saves 8.00
      const won = best([tenOff, gift('TOTE', 2, 'TOTE', G, '25.00')]);
      expect(won.appliedRuleIds).toEqual(['TOTE']);
      expect(won.totalDiscount.amount).toBe('0.00');
      expect(won.auditTrail.find(({ action }) => action === 'SELECT')?.detail).toContain('counting gifts');

      expect(best([tenOff, gift('TOTE', 2, 'TOTE', G, '7.99')]).appliedRuleIds).toEqual(['TEN']);
    });

    it('multiplies the stated value by the quantity', () => {
      const mugs: PromoRule = {
        id: 'MUGS', name: 'MUGS', priority: 2, stackable: true, ...G,
        effect: { type: 'FREE_GIFT', sku: 'MUG', quantity: 3, value: usd('3.00') },
      };
      expect(best([percentOff('TEN', 1, '10', G), mugs]).appliedRuleIds).toEqual(['MUGS']);
    });

    it.each([
      ['in the same group', G],
      ['that does not stack', { stackable: false }],
    ])('never lets a gift without a value %s beat a discount', (_label, extra) => {
      const result = best([gift('TOTE', 1, 'TOTE', extra), percentOff('TEN', 2, '10', G)]);
      expect(result.appliedRuleIds).toEqual(['TEN']);
      expect(result.rejectedPromos).toEqual([
        expect.objectContaining({ ruleId: 'TOTE', reason: 'EXCLUSIVITY_CONFLICT', conflictingRuleId: 'TEN' }),
      ]);
    });

    it('keeps a gift without a value that competes with nothing', () => {
      const result = best([percentOff('FIVE', 1, '5', G), percentOff('TEN', 2, '10', G), gift('TOTE', 3, 'TOTE')]);
      expect(result.appliedRuleIds).toEqual(['TEN', 'TOTE']);
    });
  });

  it('shows a changed gift in a diff, even under the same rule id', () => {
    const { rules: _rules, ...base } = makeBaseInput({ items: cart('80.00') });
    const tote = gift('G', 1, 'TOTE');
    const comparison = diff(base, [tote], [gift('G', 1, 'MUG')]);
    expect(comparison.isMatch).toBe(false);
    expect(comparison.giftDeltas).toEqual([
      { sku: 'MUG', legacyQuantity: 0, candidateQuantity: 1 },
      { sku: 'TOTE', legacyQuantity: 1, candidateQuantity: 0 },
    ]);
    const same = diff(base, [tote], [tote]);
    expect(same.isMatch).toBe(true);
    expect(same.giftDeltas).toEqual([]);
  });
});

describe('several lines with the same SKU', () => {
  const usd = (amount: string): Money => ({ amount, currency: 'USD' });
  const line = (lineId: string, sku: string, quantity: number, price: string, extra: Partial<CartItem> = {}): CartItem => ({
    lineId, sku, quantity, unitPrice: usd(price), ...extra,
  });
  const rule = (effect: PromoRule['effect'], extra: Partial<PromoRule> = {}): PromoRule => ({
    id: 'R', name: 'rule', priority: 1, stackable: true, effect, ...extra,
  });
  const run = (items: CartItem[], ...rules: PromoRule[]) => calculate(makeBaseInput({ items, rules }));
  const discounts = (result: ReturnType<typeof calculate>) =>
    Object.fromEntries(
      result.lineItems.filter((l) => l.totalDiscount.amount !== '0.00').map((l) => [l.lineId, l.totalDiscount.amount]),
    );

  it('needs a different lineId for each line of a SKU', () => {
    const tote = { sku: 'TOTE', quantity: 1, unitPrice: usd('25.00') };
    expect(() => run([tote, tote])).toThrow(/Duplicate cart line "TOTE"/);
    expect(() => run([line('1', 'TOTE', 1, '25.00'), line('1', 'BAG', 1, '9.00')])).toThrow(/Duplicate cart line "1"/);
    // A line without a lineId goes by its SKU
    expect(() => run([tote, line('TOTE', 'BAG', 1, '9.00')])).toThrow(DomainValidationError);
    expect(() => run([line(' ', 'BAG', 1, '9.00')])).toThrow(DomainValidationError);
  });

  it('reports each line by its lineId, or by its SKU without one', () => {
    const result = run([line('2', 'TOTE', 1, '0.00'), { sku: 'BAG', quantity: 1, unitPrice: usd('9.00') }, line('1', 'TOTE', 1, '25.00')]);
    expect(result.lineItems.map(({ lineId, sku }) => [lineId, sku])).toEqual([
      ['BAG', 'BAG'], ['1', 'TOTE'], ['2', 'TOTE'],
    ]);
  });

  it('gives the same result whatever the order of the lines', () => {
    const items = [line('1', 'A', 1, '10.00'), line('2', 'A', 1, '10.00'), line('3', 'A', 1, '10.00')];
    const ten = rule({ type: 'FIXED_OFF_ORDER', amount: usd('10.00') });
    const result = run(items, ten);
    expect(discounts(result)).toEqual({ 1: '3.34', 2: '3.33', 3: '3.33' });
    expect(run([...items].reverse(), ten)).toEqual(result);
  });

  it('changes evaluationId for a lineId, but not for one that repeats the SKU', () => {
    const plain = { sku: 'A', quantity: 1, unitPrice: usd('10.00') };
    expect(run([{ ...plain, lineId: 'A' }]).evaluationId).toBe(run([plain]).evaluationId);
    expect(run([{ ...plain, lineId: '1' }]).evaluationId).not.toBe(run([plain]).evaluationId);
  });

  it('adds the lines of a SKU together in the audit trail', () => {
    const result = run([line('1', 'A', 1, '10.00'), line('2', 'A', 3, '10.00')], rule({ type: 'PERCENT_OFF_ORDER', percent: '10' }));
    expect(result.auditTrail.find(({ action }) => action === 'APPLY')?.skuAllocations).toEqual({ A: usd('4.00') });
  });

  it('counts all lines of a SKU toward a quantity tier, but not a gift at 0.00', () => {
    const tiers = rule({ type: 'TIERED_QUANTITY', tiers: [{ minQuantity: 3, percent: '10' }] });
    expect(discounts(run([line('1', 'A', 1, '10.00'), line('2', 'A', 2, '10.00')], tiers))).toEqual({ 1: '1.00', 2: '2.00' });
    expect(discounts(run([line('1', 'A', 2, '10.00'), line('gift', 'A', 1, '0.00')], tiers))).toEqual({});
  });

  it('takes a fixed amount off every unit on every line', () => {
    const five = rule({ type: 'FIXED_OFF_SKU', targetSkus: ['A'], amount: usd('5.00') });
    expect(discounts(run([line('1', 'A', 1, '10.00'), line('2', 'A', 2, '3.00')], five))).toEqual({ 1: '5.00', 2: '6.00' });
  });

  it('counts lines together for a BOGO on one SKU, and discounts the cheapest unit', () => {
    const bogo = rule({ type: 'BOGO', buySku: 'A', buyQuantity: 2, getSku: 'A', getQuantity: 1 });
    expect(discounts(run([line('1', 'A', 1, '12.00'), line('2', 'A', 1, '10.00'), line('3', 'A', 1, '11.00')], bogo))).toEqual({ 2: '10.00' });
    expect(discounts(run([line('1', 'A', 2, '12.00'), line('gift', 'A', 1, '0.00')], bogo))).toEqual({});
  });

  it('counts lines together for a BOGO across two SKUs', () => {
    const bogo = rule({ type: 'BOGO', buySku: 'A', buyQuantity: 2, getSku: 'B', getQuantity: 1 });
    const items = [line('1', 'A', 1, '10.00'), line('2', 'A', 1, '10.00'), line('3', 'B', 1, '8.00'), line('4', 'B', 1, '6.00'), line('gift', 'B', 1, '0.00')];
    expect(discounts(run(items, bogo))).toEqual({ 4: '6.00' });
  });

  describe('in a bundle', () => {
    const bundle = (price: string) =>
      rule({ type: 'BUNDLE', items: [{ sku: 'A', quantity: 2 }, { sku: 'B', quantity: 1 }], price: usd(price) });

    it('completes a set from several lines, dearest units first', () => {
      const items = [line('1', 'A', 1, '10.00'), line('2', 'A', 1, '20.00'), line('3', 'A', 1, '20.00'), line('4', 'B', 1, '10.00')];
      // 20.00 + 20.00 + 10.00 for 40.00
      expect(discounts(run(items, bundle('40.00')))).toEqual({ 2: '4.00', 3: '4.00', 4: '2.00' });
    });

    it('stops before a set that costs more than its items', () => {
      const items = [line('1', 'A', 2, '20.00'), line('2', 'A', 2, '5.00'), line('3', 'B', 2, '10.00')];
      const result = run(items, bundle('40.00'));
      expect(result.totalItemDiscount.amount).toBe('10.00');
      expect(discounts(result)).toEqual({ 1: '8.00', 3: '2.00' });
    });

    it('does not let a gift complete a set', () => {
      const items = [line('1', 'A', 4, '20.00'), line('2', 'B', 1, '10.00'), line('gift', 'B', 1, '0.00')];
      expect(run(items, bundle('30.00')).totalItemDiscount.amount).toBe('20.00');
    });
  });

  it('keeps a paid tote and the free one it earned apart', () => {
    const gift = rule({ type: 'FREE_GIFT', sku: 'TOTE', quantity: 1 }, { appliesTo: { skus: ['TOTE'] } });
    const result = run([line('paid', 'TOTE', 1, '25.00'), line('gift', 'TOTE', 1, '0.00')], gift);
    expect(result.earnedGifts).toEqual([{ ruleId: 'R', sku: 'TOTE', quantity: 1 }]);
    expect(result.finalSubtotal.amount).toBe('25.00');
  });

  it('can exclude one line of a SKU by its tag', () => {
    const items = [line('1', 'A', 1, '10.00', { tags: ['clearance'] }), line('2', 'A', 1, '10.00')];
    const half = rule({ type: 'PERCENT_OFF_SKU', targetSkus: ['A'], percent: '50' }, { excludes: { tags: ['clearance'] } });
    expect(discounts(run(items, half))).toEqual({ 2: '5.00' });
  });

  it('compares rule sets line by line in diff()', () => {
    const { rules: _rules, ...base } = makeBaseInput({ items: [line('1', 'A', 1, '10.00'), line('2', 'A', 1, '30.00')] });
    const { lineItemDeltas } = diff(base, [], [rule({ type: 'PERCENT_OFF_ORDER', percent: '10' })]);
    expect(lineItemDeltas.map(({ lineId, delta }) => [lineId, delta.amount])).toEqual([['1', '-1.00'], ['2', '-3.00']]);
  });
});

describe('best-deal selection', () => {
  const usd = (amount: string) => ({ amount, currency: 'USD' as const });
  const percentOff = (id: string, priority: number, percent: string, extra: Partial<PromoRule> = {}): PromoRule => ({
    id,
    name: id,
    priority,
    stackable: true,
    effect: { type: 'PERCENT_OFF_ORDER', percent },
    ...extra,
  });
  const bogo = (id: string, priority: number, buySku: string, getSku: string): PromoRule => ({
    id,
    name: id,
    priority,
    stackable: true,
    effect: { type: 'BOGO', buySku, buyQuantity: 1, getSku, getQuantity: 1 },
  });
  const bestDeal = (rules: PromoRule[], overrides: Partial<PromoEvaluationInput> = {}) =>
    calculate(makeBaseInput({ selection: 'BEST_DEAL', rules, ...overrides }));

  it('picks 40% off over a higher-priority 5% off in the same group, only when asked', () => {
    const rules = [
      percentOff('FIVE', 1, '5', { exclusivityGroup: 'G' }),
      percentOff('FORTY', 2, '40', { exclusivityGroup: 'G' }),
    ];
    expect(calculate(makeBaseInput({ rules })).appliedRuleIds).toEqual(['FIVE']);

    const result = bestDeal(rules);
    expect(result.appliedRuleIds).toEqual(['FORTY']);
    expect(result.totalDiscount.amount).toBe('12.00');
    expect(result.rejectedPromos).toEqual([
      expect.objectContaining({
        ruleId: 'FIVE', reason: 'EXCLUSIVITY_CONFLICT', conflictingRuleId: 'FORTY',
      }),
    ]);
    expect(result.auditTrail).toContainEqual(
      expect.objectContaining({ stage: 'MUTUAL_EXCLUSION', action: 'SELECT' }),
    );
  });

  it('weighs a non-stackable rule against everything it would block', () => {
    const solo = percentOff('SOLO', 1, '30', { stackable: false });
    const stack = [percentOff('A', 2, '20'), percentOff('B', 3, '20')]; // 36% together

    expect(bestDeal([solo, ...stack]).appliedRuleIds).toEqual(['A', 'B']);
    expect(bestDeal([solo, stack[0]!]).appliedRuleIds).toEqual(['SOLO']);
  });

  it('counts shipping savings', () => {
    const shipping: PromoRule = {
      id: 'SHIP', name: 'Free shipping', priority: 2, stackable: true, exclusivityGroup: 'G',
      effect: { type: 'FREE_SHIPPING' },
    };
    const result = bestDeal([percentOff('TEN', 1, '10', { exclusivityGroup: 'G' }), shipping]);
    expect(result.appliedRuleIds).toEqual(['SHIP']);
  });

  it('gives units to the better of two BOGO offers', () => {
    const items: CartItem[] = [
      { sku: 'BUY', quantity: 1, unitPrice: usd('20.00') },
      { sku: 'CHEAP', quantity: 1, unitPrice: usd('5.00') },
      { sku: 'DEAR', quantity: 1, unitPrice: usd('50.00') },
    ];
    const result = bestDeal([bogo('LOW', 1, 'BUY', 'CHEAP'), bogo('HIGH', 2, 'BUY', 'DEAR')], { items });
    expect(result.appliedRuleIds).toEqual(['HIGH']);
    expect(result.rejectedPromos[0]).toMatchObject({ ruleId: 'LOW', conflictingRuleId: 'HIGH' });
  });

  it('keeps the priority outcome on a tie', () => {
    const rules = [
      percentOff('FIRST', 1, '10', { exclusivityGroup: 'G' }),
      percentOff('SECOND', 2, '10', { exclusivityGroup: 'G' }),
    ];
    const { evaluationId: _a, ...best } = bestDeal(rules);
    const { evaluationId: _b, ...priority } = calculate(makeBaseInput({ rules }));
    expect(best).toEqual(priority);
  });

  it('keeps the specific reason for a rule that never had a discount to give', () => {
    const result = bestDeal([
      percentOff('MISS', 1, '90', { appliesTo: { skus: ['NOT-IN-CART'] }, exclusivityGroup: 'G' }),
      percentOff('FIVE', 2, '5', { exclusivityGroup: 'G' }),
      percentOff('FORTY', 3, '40', { exclusivityGroup: 'G' }),
    ]);
    expect(result.appliedRuleIds).toEqual(['FORTY']);
    expect(result.rejectedPromos).toContainEqual(
      expect.objectContaining({ ruleId: 'MISS', reason: 'NO_ELIGIBLE_ITEMS' }),
    );
  });

  it('changes evaluationId only for BEST_DEAL', () => {
    const id = (selection?: PromoEvaluationInput['selection']) =>
      calculate(makeBaseInput(selection === undefined ? {} : { selection })).evaluationId;
    expect(id('PRIORITY')).toBe(id());
    expect(id('BEST_DEAL')).not.toBe(id());
  });

  describe('with too many combinations to compare them all', () => {
    const limited = ({ auditTrail }: ReturnType<typeof calculate>) =>
      auditTrail.some(({ action }) => action === 'LIMIT');
    // One of the two rules in each of 11 groups makes 2^11 combinations
    const groups = Array.from({ length: 22 }, (_, i) =>
      percentOff(`R${String(i).padStart(2, '0')}`, i, i < 11 ? '5' : '10', { exclusivityGroup: `G${i % 11}` }),
    );

    it('still finds the best rule of each group', () => {
      const result = bestDeal(groups);
      expect(limited(result)).toBe(true);
      expect(result.appliedRuleIds).toEqual(groups.slice(11).map(({ id }) => id));
    });

    it('gives up several weak offers for one that needs all their units', () => {
      const items: CartItem[] = Array.from({ length: 11 }, (_, i) => ({
        sku: `S${i}`, quantity: 1, unitPrice: usd('10.00'),
      }));
      const weak = Array.from({ length: 11 }, (_, i): PromoRule => ({
        id: `WEAK-${i}`, name: 'weak', priority: 1, stackable: true,
        effect: { type: 'BUNDLE', items: [{ sku: `S${i}`, quantity: 1 }], price: usd('9.00') },
      }));
      const strong: PromoRule = {
        id: 'STRONG', name: 'strong', priority: 2, stackable: true,
        effect: { type: 'BUNDLE', items: items.map(({ sku }) => ({ sku, quantity: 1 })), price: usd('50.00') },
      };
      const result = bestDeal([...weak, strong], { items });
      expect(limited(result)).toBe(true);
      expect(result.appliedRuleIds).toEqual(['STRONG']);
      expect(result.totalItemDiscount.amount).toBe('60.00');
    });

    it('gives the same answer whatever the order of the input', () => {
      expect(bestDeal([...groups].reverse())).toEqual(bestDeal(groups));
    });

    it('does not report a limit when it compared everything', () => {
      expect(limited(bestDeal(groups.slice(0, 5)))).toBe(false);
    });
  });

  it('matches a brute-force search over every subset of rules', () => {
    let seed = 7;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return (seed >> 8) % n;
    };
    const sku = () => `S${random(3)}`;

    for (let round = 0; round < 200; round += 1) {
      const items: CartItem[] = [0, 1, 2].map((i) => ({
        sku: `S${i}`, quantity: 1 + random(4), unitPrice: usd((random(5000) / 100).toFixed(2)),
      }));
      const rules = Array.from({ length: 5 }, (_, i): PromoRule => {
        const effects: PromoRule['effect'][] = [
          { type: 'PERCENT_OFF_ORDER', percent: String(random(60)), maxDiscount: usd('15.00') },
          { type: 'FIXED_OFF_ORDER', amount: usd(String(random(40))) },
          { type: 'PERCENT_OFF_SKU', targetSkus: [sku()], percent: String(random(101)) },
          { type: 'FREE_SHIPPING' },
          { type: 'FREE_GIFT', sku: 'GIFT', quantity: 1, value: usd(String(random(30))) },
          { type: 'FIXED_OFF_SHIPPING', amount: usd(String(random(12))) },
          { type: 'PERCENT_OFF_SHIPPING', percent: String(random(101)), maxDiscount: usd(String(1 + random(9))) },
          { type: 'FIXED_OFF_SKU', targetSkus: [sku()], amount: usd(String(random(20))) },
          {
            type: 'BUNDLE',
            items: [{ sku: 'S0', quantity: 1 + random(2) }, { sku: `S${1 + random(2)}`, quantity: 1 }],
            price: usd(String(random(60))),
          },
          { type: 'BUNDLE_ANY', quantity: 1 + random(3), price: usd(String(random(60))), maxPerOrder: 1 + random(2) },
          { type: 'BOGO', buySku: sku(), buyQuantity: 1 + random(2), getSku: sku(), getQuantity: 1 },
          { type: 'BOGO', buySku: sku(), buyQuantity: 1, getSku: sku(), getQuantity: 1, discountPercent: '50', maxPerOrder: 1 + random(2) },
          { type: 'BOGO_ANY', buyQuantity: 1 + random(2), getQuantity: 1 + random(2), maxPerOrder: 1 + random(2) },
          {
            type: 'TIERED_SPEND',
            tiers: [
              { minSubtotal: usd('30.00'), percent: String(random(40)) },
              { minSubtotal: usd('80.00'), percent: String(random(60)) },
            ],
          },
          {
            type: 'TIERED_QUANTITY',
            tiers: [
              { minQuantity: 2, percent: String(random(40)) },
              { minQuantity: 3, unitPrice: usd(String(random(30))) },
            ],
          },
        ];
        return {
          id: `R${i}`,
          name: `R${i}`,
          priority: random(4),
          stackable: random(5) !== 0,
          ...(random(2) === 0 ? { exclusivityGroup: `G${random(2)}` } : {}),
          ...(random(3) === 0 ? { excludes: { skus: [sku()] } } : {}),
          effect: effects[random(effects.length)]!,
        };
      });

      const saving = ({ totalDiscount, appliedRuleIds }: ReturnType<typeof calculate>) =>
        rules.reduce(
          (sum, { id, effect }) =>
            effect.type === 'FREE_GIFT' && appliedRuleIds.includes(id) ? sum.plus(effect.value!.amount) : sum,
          new Decimal(totalDiscount.amount),
        ).toNumber();

      let largest = 0;
      for (let mask = 0; mask < 1 << rules.length; mask += 1) {
        const subset = rules.filter((_, i) => (mask >> i) & 1);
        const result = calculate(makeBaseInput({ items, rules: subset }));
        expect(result.ruleDiscounts.map(({ ruleId }) => ruleId)).toEqual(result.appliedRuleIds);
        expect(
          result.ruleDiscounts.reduce((sum, { discount }) => sum.plus(discount.amount), new Decimal(0)).toFixed(2),
          `rule discounts, round ${round}`,
        ).toBe(result.totalDiscount.amount);
        const total = saving(result);
        largest = Math.max(largest, total);
      }
      expect(saving(bestDeal(rules, { items })), `round ${round}`).toBe(largest);
    }
  });
});

describe('ruleDiscounts', () => {
  const usd = (amount: string): Money => ({ amount, currency: 'USD' });
  const rule = (id: string, priority: number, effect: PromoRule['effect'], extra: Partial<PromoRule> = {}): PromoRule => ({
    id, name: id, priority, stackable: true, effect, ...extra,
  });
  const tote = (value?: string, quantity = 1): PromoRule['effect'] => ({
    type: 'FREE_GIFT', sku: 'TOTE', quantity, ...(value !== undefined ? { value: usd(value) } : {}),
  });
  const run = (rules: PromoRule[]) => calculate(makeBaseInput({ rules }));

  it('lists what each rule took off items and shipping, in the order they applied', () => {
    const result = run([
      rule('SHIP', 3, { type: 'FREE_SHIPPING' }),
      rule('FIVE', 2, { type: 'FIXED_OFF_ORDER', amount: usd('5.00') }),
      rule('TEN', 1, { type: 'PERCENT_OFF_ORDER', percent: '10' }),
    ]);
    expect(result.ruleDiscounts).toEqual([
      { ruleId: 'TEN', discount: usd('3.00') },
      { ruleId: 'FIVE', discount: usd('5.00') },
      { ruleId: 'SHIP', discount: usd('10.00') },
    ]);
    expect(result.totalDiscount).toEqual(usd('18.00'));
  });

  it('reports what a rule really took off when the price runs out first', () => {
    const result = run([
      rule('BIG', 1, { type: 'FIXED_OFF_ORDER', amount: usd('25.00') }),
      rule('MORE', 2, { type: 'FIXED_OFF_ORDER', amount: usd('25.00') }),
    ]);
    expect(result.ruleDiscounts.map(({ discount }) => discount.amount)).toEqual(['25.00', '5.00']);
  });

  it('leaves out rejected rules, and is empty without rules', () => {
    const result = run([
      rule('WINS', 1, { type: 'PERCENT_OFF_ORDER', percent: '10' }, { exclusivityGroup: 'G' }),
      rule('LOSES', 2, { type: 'PERCENT_OFF_ORDER', percent: '20' }, { exclusivityGroup: 'G' }),
    ]);
    expect(result.ruleDiscounts.map(({ ruleId }) => ruleId)).toEqual(['WINS']);
    expect(run([]).ruleDiscounts).toEqual([]);
  });

  it('reports the stated value of a gift apart from the discount', () => {
    const result = run([rule('TOTE', 1, tote('12.50', 2))]);
    expect(result.ruleDiscounts).toEqual([{ ruleId: 'TOTE', discount: usd('0.00'), giftValue: usd('25.00') }]);
    expect(result.totalDiscount).toEqual(usd('0.00'));
  });

  it('tells a gift worth 0.00 from a gift without a stated value', () => {
    expect(run([rule('G', 1, tote('0.00'))]).ruleDiscounts[0]?.giftValue).toEqual(usd('0.00'));
    expect(run([rule('G', 1, tote())]).ruleDiscounts[0]).not.toHaveProperty('giftValue');
  });
});

describe('diff()', () => {
  it('reports exact match when legacy and candidate rules produce identical outcomes', () => {
    const base = {
      market: 'US',
      currency: 'USD' as const,
      asOf: AS_OF,
      shippingCost: { amount: '5.00', currency: 'USD' as const },
      items: [
        { sku: 'SKU-A', quantity: 2, unitPrice: { amount: '25.00', currency: 'USD' as const } },
      ],
    };

    const rules: PromoRule[] = [
      {
        id: 'SAVE10',
        name: '10% off',
        priority: 1,
        stackable: true,
        effect: { type: 'PERCENT_OFF_ORDER', percent: '10' },
      },
    ];

    const comparison = diff(base, rules, rules);

    expect(comparison.isMatch).toBe(true);
    expect(comparison.legacyEvaluationId).toBe(comparison.candidateEvaluationId);
    expect(comparison.grandTotalDelta.amount).toBe('0.00');
    expect(comparison.totalDiscountDelta.amount).toBe('0.00');
    expect(comparison.addedRuleIds).toEqual([]);
    expect(comparison.removedRuleIds).toEqual([]);
  });

  it('captures signed deltas and added/removed rules during shadow validation', () => {
    const base = {
      market: 'US',
      currency: 'USD' as const,
      asOf: AS_OF,
      shippingCost: { amount: '10.00', currency: 'USD' as const },
      items: [
        { sku: 'SKU-A', quantity: 1, unitPrice: { amount: '100.00', currency: 'USD' as const } },
      ],
    };

    const legacyRules: PromoRule[] = [
      {
        id: 'LEGACY-10',
        name: '10% off',
        priority: 1,
        stackable: true,
        effect: { type: 'PERCENT_OFF_ORDER', percent: '10' },
      },
    ];

    const candidateRules: PromoRule[] = [
      {
        id: 'CANDIDATE-20',
        name: '20% off',
        priority: 1,
        stackable: true,
        effect: { type: 'PERCENT_OFF_ORDER', percent: '20' },
      },
    ];

    const comparison = diff(base, legacyRules, candidateRules);

    expect(comparison.isMatch).toBe(false);
    expect(comparison.grandTotalDelta.amount).toBe('-10.00');
    expect(comparison.totalDiscountDelta.amount).toBe('10.00');
    expect(comparison.addedRuleIds).toEqual(['CANDIDATE-20']);
    expect(comparison.removedRuleIds).toEqual(['LEGACY-10']);
    expect(comparison.lineItemDeltas).toEqual([
      {
        lineId: 'SKU-A',
        sku: 'SKU-A',
        legacyFinalSubtotal: { amount: '90.00', currency: 'USD' },
        candidateFinalSubtotal: { amount: '80.00', currency: 'USD' },
        delta: { amount: '-10.00', currency: 'USD' },
      },
    ]);
  });
});
