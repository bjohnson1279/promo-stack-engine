import {
  calculate,
  type CustomerDetails,
  type PromoEvaluationInput,
  type PromoEvaluationResult,
  type RejectedPromo,
  type RuleDiscount,
} from 'promo-stack-engine';
import type { RuleDefinition } from './definition.js';
import type { RuleTotal } from './usage-store.js';

export type UnavailableReason =
  | 'CUSTOMER_REQUIRED'
  | 'CUSTOMER_LIMIT_REACHED'
  | 'USAGE_LIMIT_REACHED'
  | 'BUDGET_EXHAUSTED'
  | 'CURRENCY_NOT_BUDGETED';

/** A rule that this cart would have earned, had a limit not stopped it. */
export interface UnavailableRule {
  readonly ruleId: string;
  readonly name: string;
  readonly reason: UnavailableReason;
}

export interface Cart extends Omit<PromoEvaluationInput, 'rules' | 'customer'> {
  /** The ID counts uses per customer. The engine never sees it. */
  readonly customer?: CustomerDetails & { readonly id?: string };
}

export interface PricedCart {
  readonly result: PromoEvaluationResult;
  readonly unavailable: readonly UnavailableRule[];
}

/** Where the counters come from. */
export interface UsageReader {
  getTotal(ruleId: string): Promise<RuleTotal>;
  getCustomerUses(customerId: string, ruleId: string): Promise<number>;
}

const normalizeCode = (code: string): string => code.trim().toUpperCase();

/**
 * The rejections a shopper may hear about: for a coupon, only once they entered its code,
 * and for any other rule, not when it is for another market or time. The rest would give
 * away offers that are not announced.
 */
export function visibleRejections(
  { rejectedPromos }: PromoEvaluationResult,
  definitions: readonly RuleDefinition[],
  codes: readonly string[] = [],
): RejectedPromo[] {
  const entered = new Set(codes.map(normalizeCode));
  const ruleCodes = new Map(definitions.map(({ rule }) => [rule.id, rule.code]));
  return rejectedPromos.filter(({ ruleId, reason }) => {
    const code = ruleCodes.get(ruleId);
    return code !== undefined
      ? entered.has(normalizeCode(code))
      : reason !== 'NOT_ACTIVE' && reason !== 'MARKET_MISMATCH';
  });
}

export const toCents = (amount: string): number => Math.round(Number(amount) * 100);

/** What a rule costs its budget: the money it took off, plus the stated value of its gift. */
export function budgetCost({ discount, giftValue }: RuleDiscount): number {
  return toCents(discount.amount) + (giftValue !== undefined ? toCents(giftValue.amount) : 0);
}

/**
 * Prices a cart with the rules that still have uses and budget left.
 *
 * It evaluates first and then checks only the limited rules that applied. If one is used
 * up, it is dropped and the cart is priced again, which lets a rule it had blocked apply.
 * Each pass drops at least one rule, so this ends.
 */
export async function priceCart(
  { customer, ...cart }: Cart,
  definitions: readonly RuleDefinition[],
  usage: UsageReader,
): Promise<PricedCart> {
  const { id: customerId, ...details } = customer ?? {};
  const byId = new Map(definitions.map((definition) => [definition.rule.id, definition]));
  const unavailable: UnavailableRule[] = [];
  const totals = new Map<string, Promise<RuleTotal>>();
  const customerUses = new Map<string, Promise<number>>();

  const once = <T>(cache: Map<string, Promise<T>>, ruleId: string, read: () => Promise<T>): Promise<T> => {
    const value = cache.get(ruleId) ?? read();
    cache.set(ruleId, value);
    return value;
  };

  const findReason = async (applied: RuleDiscount): Promise<UnavailableReason | undefined> => {
    const { ruleId } = applied;
    const limits = byId.get(ruleId)?.limits;
    if (limits?.usesPerCustomer !== undefined) {
      if (customerId === undefined) {
        return 'CUSTOMER_REQUIRED';
      }
      const used = await once(customerUses, ruleId, () => usage.getCustomerUses(customerId, ruleId));
      if (used >= limits.usesPerCustomer) {
        return 'CUSTOMER_LIMIT_REACHED';
      }
    }
    if (limits?.budget !== undefined && limits.budget[cart.currency] === undefined) {
      return 'CURRENCY_NOT_BUDGETED';
    }
    if (limits?.totalUses !== undefined || limits?.budget !== undefined) {
      const total = await once(totals, ruleId, () => usage.getTotal(ruleId));
      // A counter that should exist but does not counts as used up
      if (limits.totalUses !== undefined && (total.usesLeft ?? 0) < 1) {
        return 'USAGE_LIMIT_REACHED';
      }
      if (limits.budget !== undefined && (total.budgetLeft[cart.currency] ?? 0) < Math.max(1, budgetCost(applied))) {
        return 'BUDGET_EXHAUSTED';
      }
    }
    return undefined;
  };

  for (;;) {
    const result = calculate({
      ...cart,
      customer: details,
      rules: [...byId.values()].map(({ rule }) => rule),
    });
    const reasons = await Promise.all(result.ruleDiscounts.map(findReason));
    const dropped = result.ruleDiscounts.flatMap(({ ruleId }, i): UnavailableRule[] => {
      const reason = reasons[i];
      return reason === undefined ? [] : [{ ruleId, name: byId.get(ruleId)!.rule.name, reason }];
    });
    if (dropped.length === 0) {
      return { result, unavailable };
    }
    unavailable.push(...dropped);
    for (const { ruleId } of dropped) byId.delete(ruleId);
  }
}
