import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { Decimal } from 'decimal.js';
import { calculate, diff } from '../engine.js';
import { prorateLargestRemainder } from '../prorate.js';
import type {
  CartItem,
  CurrencyCode,
  ItemSelector,
  PromoEffect,
  PromoEvaluationInput,
  PromoRule,
} from '../types.js';

const CURRENCY: CurrencyCode = 'USD';
const AS_OF = '2026-06-15T12:00:00.000Z';
const CATEGORIES = ['shoes', 'apparel', 'accessories'] as const;
const TAGS = ['sale', 'clearance', 'vip', 'new'] as const;
const CODES = ['SAVE10', 'VIP20', 'FREESHIP'] as const;
const EXCLUSIVITY_GROUPS = ['ORDER_PROMO', 'SITEWIDE', 'SHIPPING'] as const;

function centsToAmount(cents: number): string {
  return new Decimal(cents).div(100).toFixed(2);
}

const arbNonEmptySelector = (skuPool: readonly string[]): fc.Arbitrary<ItemSelector> =>
  fc
    .record({
      skus: fc.option(fc.uniqueArray(fc.constantFrom(...skuPool), { minLength: 1, maxLength: 3 }), {
        nil: undefined,
      }),
      categories: fc.option(
        fc.uniqueArray(fc.constantFrom(...CATEGORIES), { minLength: 1, maxLength: 2 }),
        { nil: undefined },
      ),
      tags: fc.option(fc.uniqueArray(fc.constantFrom(...TAGS), { minLength: 1, maxLength: 2 }), {
        nil: undefined,
      }),
    })
    .filter(
      (sel) =>
        (sel.skus !== undefined && sel.skus.length > 0) ||
        (sel.categories !== undefined && sel.categories.length > 0) ||
        (sel.tags !== undefined && sel.tags.length > 0),
    )
    .map((sel) => ({
      ...(sel.skus !== undefined ? { skus: sel.skus } : {}),
      ...(sel.categories !== undefined ? { categories: sel.categories } : {}),
      ...(sel.tags !== undefined ? { tags: sel.tags } : {}),
    }));

const arbCartItems: fc.Arbitrary<CartItem[]> = fc
  .uniqueArray(
    fc.record({
      sku: fc.integer({ min: 1, max: 20 }).map((num) => `SKU-${String(num).padStart(2, '0')}`),
      quantity: fc.integer({ min: 1, max: 6 }),
      unitPriceCents: fc.integer({ min: 1, max: 25000 }),
      category: fc.option(fc.constantFrom(...CATEGORIES), { nil: undefined }),
      tags: fc.option(fc.uniqueArray(fc.constantFrom(...TAGS), { minLength: 1, maxLength: 3 }), {
        nil: undefined,
      }),
    }),
    { minLength: 1, maxLength: 8, selector: (item) => item.sku },
  )
  .map((items) =>
    items.map((item) => ({
      sku: item.sku,
      quantity: item.quantity,
      unitPrice: { amount: centsToAmount(item.unitPriceCents), currency: CURRENCY },
      ...(item.category !== undefined ? { category: item.category } : {}),
      ...(item.tags !== undefined ? { tags: item.tags } : {}),
    })),
  );

function arbEffect(skuPool: readonly string[]): fc.Arbitrary<PromoEffect> {
  const arbPercent = fc.integer({ min: 1, max: 100 }).map((n) => String(n));
  const arbMaxDiscount = fc.option(
    fc.integer({ min: 100, max: 15000 }).map((c) => ({ amount: centsToAmount(c), currency: CURRENCY })),
    { nil: undefined },
  );

  return fc.oneof(
    fc
      .record({
        percent: arbPercent,
        maxDiscount: arbMaxDiscount,
      })
      .map(({ percent, maxDiscount }) => ({
        type: 'PERCENT_OFF_ORDER' as const,
        percent,
        ...(maxDiscount !== undefined ? { maxDiscount } : {}),
      })),
    fc.integer({ min: 1, max: 50000 }).map((c) => ({
      type: 'FIXED_OFF_ORDER' as const,
      amount: { amount: centsToAmount(c), currency: CURRENCY },
    })),
    fc
      .record({
        targetSkus: fc.uniqueArray(fc.constantFrom(...skuPool), { minLength: 1, maxLength: 3 }),
        percent: arbPercent,
        maxDiscount: arbMaxDiscount,
      })
      .map(({ targetSkus, percent, maxDiscount }) => ({
        type: 'PERCENT_OFF_SKU' as const,
        targetSkus,
        percent,
        ...(maxDiscount !== undefined ? { maxDiscount } : {}),
      })),
    fc
      .record({
        buySku: fc.constantFrom(...skuPool),
        buyQuantity: fc.integer({ min: 1, max: 3 }),
        getSku: fc.constantFrom(...skuPool),
        getQuantity: fc.integer({ min: 1, max: 2 }),
        discountPercent: fc.option(fc.constantFrom('50', '100'), { nil: undefined }),
      })
      .map((bogo) => ({
        type: 'BOGO' as const,
        buySku: bogo.buySku,
        buyQuantity: bogo.buyQuantity,
        getSku: bogo.getSku,
        getQuantity: bogo.getQuantity,
        ...(bogo.discountPercent !== undefined ? { discountPercent: bogo.discountPercent } : {}),
      })),
    fc.constant({ type: 'FREE_SHIPPING' as const }),
  );
}

function arbRules(skuPool: readonly string[], maxRules = 10): fc.Arbitrary<PromoRule[]> {
  return fc
    .uniqueArray(
      fc.record({
        id: fc.integer({ min: 1, max: 30 }).map((num) => `RULE-${String(num).padStart(2, '0')}`),
        code: fc.option(fc.constantFrom(...CODES), { nil: undefined }),
        priority: fc.integer({ min: -5, max: 50 }),
        markets: fc.option(fc.constantFrom(['US'] as const, ['US', 'CA'] as const, ['EU'] as const), {
          nil: undefined,
        }),
        minSubtotalCents: fc.option(fc.integer({ min: 0, max: 30000 }), { nil: undefined }),
        exclusivityGroup: fc.option(fc.constantFrom(...EXCLUSIVITY_GROUPS), { nil: undefined }),
        stackable: fc.boolean(),
        appliesTo: fc.option(arbNonEmptySelector(skuPool), { nil: undefined }),
        excludes: fc.option(arbNonEmptySelector(skuPool), { nil: undefined }),
        effect: arbEffect(skuPool),
      }),
      { minLength: 0, maxLength: maxRules, selector: (r) => r.id },
    )
    .map((rules) =>
      rules.map((r): PromoRule => ({
        id: r.id,
        ...(r.code !== undefined ? { code: r.code } : {}),
        name: `Promo ${r.id}`,
        priority: r.priority,
        ...(r.markets !== undefined ? { markets: r.markets } : {}),
        ...(r.minSubtotalCents !== undefined
          ? { minSubtotal: { amount: centsToAmount(r.minSubtotalCents), currency: CURRENCY } }
          : {}),
        ...(r.exclusivityGroup !== undefined ? { exclusivityGroup: r.exclusivityGroup } : {}),
        stackable: r.stackable,
        ...(r.appliesTo !== undefined ? { appliesTo: r.appliesTo } : {}),
        ...(r.excludes !== undefined ? { excludes: r.excludes } : {}),
        effect: r.effect,
      })),
    );
}

const arbEvaluationInput: fc.Arbitrary<PromoEvaluationInput> = arbCartItems.chain((items) => {
  const skuPool = items.map((item) => item.sku);
  return fc
    .record({
      shippingCents: fc.integer({ min: 0, max: 5000 }),
      codes: fc.option(fc.uniqueArray(fc.constantFrom(...CODES), { minLength: 0, maxLength: 3 }), {
        nil: undefined,
      }),
      rules: arbRules(skuPool, 10),
    })
    .map(({ shippingCents, codes, rules }) => ({
      market: 'US',
      currency: CURRENCY,
      asOf: AS_OF,
      items,
      shippingCost: { amount: centsToAmount(shippingCents), currency: CURRENCY },
      ...(codes !== undefined ? { codes } : {}),
      rules,
    }));
});

function deterministicPermute<T>(arr: readonly T[], seed: number): T[] {
  const copy = [...arr];
  let state = (seed >>> 0) || 1;
  for (let i = copy.length - 1; i > 0; i -= 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = state % (i + 1);
    const tmp = copy[i]!;
    copy[i] = copy[j]!;
    copy[j] = tmp;
  }
  return copy;
}

describe('Property-based domain invariants (fast-check)', () => {
  it('prorateLargestRemainder conserves exact pennies and is invariant to target ordering', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 100000 }),
        fc.uniqueArray(
          fc.record({
            sku: fc.integer({ min: 1, max: 30 }).map((n) => `SKU-${String(n).padStart(2, '0')}`),
            weightCents: fc.integer({ min: 1, max: 50000 }),
          }),
          { minLength: 1, maxLength: 15, selector: (t) => t.sku },
        ),
        fc.integer({ min: 1, max: 100000 }),
        (discountCents, rawTargets, permSeed) => {
          const discount = new Decimal(discountCents).div(100);
          const targets = rawTargets.map((t) => ({
            sku: t.sku,
            weight: new Decimal(t.weightCents).div(100),
          }));

          const forward = prorateLargestRemainder(discount, targets);
          const permuted = prorateLargestRemainder(discount, deterministicPermute(targets, permSeed));

          let sum = new Decimal(0);
          for (const target of targets) {
            const alloc = forward.get(target.sku);
            const permAlloc = permuted.get(target.sku);
            expect(alloc).toBeDefined();
            expect(permAlloc).toBeDefined();
            expect(alloc!.gte(0)).toBe(true);
            expect(alloc!.toFixed(2)).toBe(permAlloc!.toFixed(2));
            expect(alloc!.decimalPlaces()).toBeLessThanOrEqual(2);
            sum = sum.plus(alloc!);
          }
          expect(sum.toFixed(2)).toBe(discount.toFixed(2));
        },
      ),
      { numRuns: 200 },
    );
  });

  it('calculate() preserves exact penny ledger conservation and zero-floor non-negativity', () => {
    fc.assert(
      fc.property(arbEvaluationInput, (input) => {
        const res = calculate(input);

        let sumOriginal = new Decimal(0);
        let sumDiscount = new Decimal(0);
        let sumFinal = new Decimal(0);

        for (const line of res.lineItems) {
          const orig = new Decimal(line.originalSubtotal.amount);
          const disc = new Decimal(line.totalDiscount.amount);
          const fin = new Decimal(line.finalSubtotal.amount);

          expect(orig.gte(0)).toBe(true);
          expect(disc.gte(0)).toBe(true);
          expect(fin.gte(0)).toBe(true);
          expect(fin.lte(orig)).toBe(true);
          expect(orig.minus(disc).toFixed(2)).toBe(fin.toFixed(2));

          sumOriginal = sumOriginal.plus(orig);
          sumDiscount = sumDiscount.plus(disc);
          sumFinal = sumFinal.plus(fin);
        }

        expect(sumOriginal.toFixed(2)).toBe(res.originalSubtotal.amount);
        expect(sumDiscount.toFixed(2)).toBe(res.totalItemDiscount.amount);
        expect(sumFinal.toFixed(2)).toBe(res.finalSubtotal.amount);

        const shipCost = new Decimal(res.shippingCost.amount);
        const shipDisc = new Decimal(res.shippingDiscount.amount);
        const finalShip = new Decimal(res.finalShipping.amount);
        expect(shipDisc.gte(0)).toBe(true);
        expect(shipDisc.lte(shipCost)).toBe(true);
        expect(shipCost.minus(shipDisc).toFixed(2)).toBe(finalShip.toFixed(2));

        const totalDiscount = new Decimal(res.totalDiscount.amount);
        const grandTotal = new Decimal(res.grandTotal.amount);
        expect(sumDiscount.plus(shipDisc).toFixed(2)).toBe(totalDiscount.toFixed(2));
        expect(sumFinal.plus(finalShip).toFixed(2)).toBe(grandTotal.toFixed(2));
        expect(grandTotal.gte(0)).toBe(true);
      }),
      { numRuns: 200 },
    );
  });

  it('calculate() is strictly invariant to input item, rule, tag, and code ordering', () => {
    fc.assert(
      fc.property(arbEvaluationInput, fc.integer({ min: 1, max: 100000 }), (input, seed) => {
        const permutedInput: PromoEvaluationInput = {
          ...input,
          items: deterministicPermute(input.items, seed).map((item) => ({
            ...item,
            ...(item.tags !== undefined ? { tags: deterministicPermute(item.tags, seed + 1) } : {}),
          })),
          rules: deterministicPermute(input.rules, seed + 2),
          ...(input.codes !== undefined
            ? { codes: deterministicPermute(input.codes, seed + 3) }
            : {}),
        };

        const resA = calculate(input);
        const resB = calculate(permutedInput);

        expect(resA.evaluationId).toBe(resB.evaluationId);
        expect(resA.grandTotal).toEqual(resB.grandTotal);
        expect(resA.totalDiscount).toEqual(resB.totalDiscount);
        expect(resA.lineItems).toEqual(resB.lineItems);
        expect(resA.appliedRuleIds).toEqual(resB.appliedRuleIds);
        expect(resA.rejectedPromos).toEqual(resB.rejectedPromos);
      }),
      { numRuns: 150 },
    );
  });

  it('calculate() partitions every rule cleanly and enforces exclusivity & non-stackable invariants', () => {
    fc.assert(
      fc.property(arbEvaluationInput, (input) => {
        const res = calculate(input);
        const ruleById = new Map(input.rules.map((r) => [r.id, r]));

        const appliedSet = new Set(res.appliedRuleIds);
        const rejectedSet = new Set(res.rejectedPromos.map((r) => r.ruleId));

        // Every input rule is either applied or rejected, never both
        expect(appliedSet.size).toBe(res.appliedRuleIds.length);
        expect(rejectedSet.size).toBe(res.rejectedPromos.length);
        expect(appliedSet.size + rejectedSet.size).toBe(input.rules.length);

        for (const id of appliedSet) {
          expect(rejectedSet.has(id)).toBe(false);
          expect(ruleById.has(id)).toBe(true);
        }

        // Exclusivity group uniqueness & non-stackable exclusivity
        const seenGroups = new Set<string>();
        let hasNonStackable = false;
        for (const id of res.appliedRuleIds) {
          const rule = ruleById.get(id)!;
          if (!rule.stackable) {
            hasNonStackable = true;
          }
          if (rule.exclusivityGroup !== undefined) {
            expect(seenGroups.has(rule.exclusivityGroup)).toBe(false);
            seenGroups.add(rule.exclusivityGroup);
          }
        }
        if (hasNonStackable) {
          expect(res.appliedRuleIds.length).toBe(1);
        }
      }),
      { numRuns: 200 },
    );
  });

  it('diff() satisfies identity and anti-symmetry invariants across arbitrary rule pairs', () => {
    const arbDiffPair = arbCartItems.chain((items) => {
      const skuPool = items.map((i) => i.sku);
      return fc
        .record({
          shippingCents: fc.integer({ min: 0, max: 3000 }),
          codes: fc.option(fc.uniqueArray(fc.constantFrom(...CODES), { minLength: 0, maxLength: 3 }), {
            nil: undefined,
          }),
          legacyRules: arbRules(skuPool, 6),
          candidateRules: arbRules(skuPool, 6),
        })
        .map(({ shippingCents, codes, legacyRules, candidateRules }) => ({
          baseInput: {
            market: 'US',
            currency: CURRENCY,
            asOf: AS_OF,
            items,
            shippingCost: { amount: centsToAmount(shippingCents), currency: CURRENCY },
            ...(codes !== undefined ? { codes } : {}),
          },
          legacyRules,
          candidateRules,
        }));
    });

    fc.assert(
      fc.property(arbDiffPair, ({ baseInput, legacyRules, candidateRules }) => {
        const selfDiff = diff(baseInput, legacyRules, legacyRules);
        expect(selfDiff.isMatch).toBe(true);
        expect(selfDiff.grandTotalDelta.amount).toBe('0.00');
        expect(selfDiff.totalDiscountDelta.amount).toBe('0.00');
        expect(selfDiff.addedRuleIds).toEqual([]);
        expect(selfDiff.removedRuleIds).toEqual([]);

        const forward = diff(baseInput, legacyRules, candidateRules);
        const reverse = diff(baseInput, candidateRules, legacyRules);

        expect(forward.isMatch).toBe(reverse.isMatch);
        expect(
          new Decimal(forward.grandTotalDelta.amount)
            .plus(new Decimal(reverse.grandTotalDelta.amount))
            .isZero(),
        ).toBe(true);
        expect(
          new Decimal(forward.totalDiscountDelta.amount)
            .plus(new Decimal(reverse.totalDiscountDelta.amount))
            .isZero(),
        ).toBe(true);
        expect([...forward.addedRuleIds].sort()).toEqual([...reverse.removedRuleIds].sort());
        expect([...forward.removedRuleIds].sort()).toEqual([...reverse.addedRuleIds].sort());
      }),
      { numRuns: 100 },
    );
  });
});
