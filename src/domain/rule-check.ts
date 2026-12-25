import { Decimal } from 'decimal.js';
import {
  comparePriority,
  getRuleCurrencyMismatch,
  normalizeCode,
  normalizeRules,
  parseIsoTimestamp,
} from './engine.js';
import {
  CURRENCY_CODES,
  type CurrencyCode,
  type ItemSelector,
  type PromoRule,
  type RuleCheckInput,
  type RuleFinding,
} from './types.js';

/** A rule with what the comparisons need, worked out once. */
interface CheckedRule {
  readonly rule: PromoRule;
  readonly startsMs: number;
  readonly endsMs: number;
  readonly code: string | undefined;
  /** Undefined means every market. */
  readonly markets: readonly string[] | undefined;
  /** The cart currencies that every amount in the rule allows. */
  readonly allowedCurrencies: readonly CurrencyCode[];
  /** Those that a cart in the rule's markets can have. */
  readonly cartCurrencies: readonly CurrencyCode[];
  /** Whether a usage limit or budget can end it. */
  readonly limited: boolean;
}

const quote = (id: string): string => `"${id}"`;

const isSubset = <T>(inner: readonly T[], outer: readonly T[]): boolean =>
  inner.every((value) => outer.includes(value));

const isPositive = (amount: string): boolean => new Decimal(amount).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).gt(0);

/** Whether some cart could meet the market, time, and currency of both rules. */
function overlaps(a: CheckedRule, b: CheckedRule): boolean {
  return (
    a.startsMs <= b.endsMs &&
    b.startsMs <= a.endsMs &&
    (a.markets === undefined || b.markets === undefined || a.markets.some((market) => b.markets!.includes(market))) &&
    a.cartCurrencies.some((currency) => b.cartCurrencies.includes(currency))
  );
}

/** The only SKUs a rule can act on, or undefined when it does not name them. */
function namedSkus({ appliesTo, effect }: PromoRule): readonly string[] | undefined {
  switch (effect.type) {
    case 'PERCENT_OFF_SKU':
    case 'FIXED_OFF_SKU':
      return effect.targetSkus;
    case 'BOGO':
      return [effect.getSku];
    case 'BUNDLE':
      return effect.items.map(({ sku }) => sku);
    default:
      return appliesTo?.categories?.length || appliesTo?.tags?.length ? undefined : appliesTo?.skus;
  }
}

const isSelectorSubset = (inner: ItemSelector, outer: ItemSelector): boolean =>
  (['skus', 'categories', 'tags'] as const).every((key) => isSubset(inner[key] ?? [], outer[key] ?? []));

/** Whether every item that `inner` can act on is one that `outer` acts on too. */
function targetsAllOf(outer: PromoRule, inner: PromoRule): boolean {
  const innerSkus = namedSkus(inner);
  const { appliesTo, excludes, effect } = outer;
  if (excludes !== undefined && (inner.excludes === undefined || !isSelectorSubset(excludes, inner.excludes))) {
    return false;
  }
  if (
    appliesTo !== undefined &&
    !(innerSkus !== undefined && isSubset(innerSkus, appliesTo.skus ?? [])) &&
    !(inner.appliesTo !== undefined && isSelectorSubset(inner.appliesTo, appliesTo))
  ) {
    return false;
  }
  return !('targetSkus' in effect) || (innerSkus !== undefined && isSubset(innerSkus, effect.targetSkus));
}

/**
 * Whether `outer` gives something on every cart that meets its conditions and that `inner`
 * gives something on. Offers that need a quantity or spend of their own never count.
 */
function alwaysGives({ effect }: PromoRule, inner: PromoRule): boolean {
  switch (effect.type) {
    case 'PERCENT_OFF_ORDER':
    case 'PERCENT_OFF_SKU':
      return new Decimal(effect.percent).gt(0) && (!effect.maxDiscount || isPositive(effect.maxDiscount.amount));
    case 'FIXED_OFF_ORDER':
      return isPositive(effect.amount.amount);
    case 'FIXED_OFF_SKU':
      return isPositive(effect.amount.amount) && (!effect.maxDiscount || isPositive(effect.maxDiscount.amount));
    case 'FREE_GIFT':
      return true;
    case 'FREE_SHIPPING':
    case 'FIXED_OFF_SHIPPING':
    case 'PERCENT_OFF_SHIPPING':
      // Shipping can already be free, unless the other rule needs a shipping cost too
      return (
        inner.effect.type.endsWith('_SHIPPING') &&
        (effect.type === 'FREE_SHIPPING' ||
          (effect.type === 'FIXED_OFF_SHIPPING'
            ? isPositive(effect.amount.amount)
            : new Decimal(effect.percent).gt(0) && (!effect.maxDiscount || isPositive(effect.maxDiscount.amount))))
      );
    case 'BUNDLE':
    case 'BUNDLE_ANY':
    case 'BOGO':
    case 'BOGO_ANY':
    case 'TIERED_SPEND':
    case 'TIERED_QUANTITY':
      return false;
  }
}

/**
 * Whether `outer` would apply on every cart that `inner` would, if no other rule were in
 * the way. When in doubt it says no. Carts with nothing to pay, or so little that a
 * percentage rounds to 0.00, are left out of account.
 */
function covers(outer: CheckedRule, inner: CheckedRule): boolean {
  const { rule: a } = outer;
  const { rule: b } = inner;
  const need = a.customerConditions;
  const have = b.customerConditions;
  const meetsList = (list: 'segments' | 'loyaltyTiers'): boolean =>
    need?.[list] === undefined || (have?.[list] !== undefined && isSubset(have[list], need[list]));
  return (
    !outer.limited &&
    (outer.markets === undefined || (inner.markets !== undefined && isSubset(inner.markets, outer.markets))) &&
    outer.startsMs <= inner.startsMs &&
    outer.endsMs >= inner.endsMs &&
    (outer.code === undefined || outer.code === inner.code) &&
    (!need?.firstOrderOnly || have?.firstOrderOnly === true) &&
    meetsList('segments') &&
    meetsList('loyaltyTiers') &&
    isSubset(inner.cartCurrencies, outer.allowedCurrencies) &&
    // The currencies match by now, so the amounts can be compared
    (a.minSubtotal === undefined || new Decimal(b.minSubtotal?.amount ?? 0).gte(a.minSubtotal.amount)) &&
    targetsAllOf(a, b) &&
    alwaysGives(a, b)
  );
}

function findDuplicateCodes(rules: readonly CheckedRule[]): RuleFinding[] {
  const byCode = new Map<string, CheckedRule[]>();
  const findings: RuleFinding[] = [];
  for (const checked of rules) {
    const { code, rule } = checked;
    if (code === undefined) {
      continue;
    }
    const sameCode = byCode.get(code) ?? [];
    const others = sameCode.filter((other) => overlaps(checked, other)).map((other) => other.rule.id);
    if (others.length > 0) {
      findings.push({
        code: 'DUPLICATE_CODE',
        severity: 'WARNING',
        ruleId: rule.id,
        relatedRuleIds: others,
        message: `Rule ${quote(rule.id)} has the same coupon code (${quote(code)}) as ${others.map(quote).join(', ')}, so one code unlocks them all`,
      });
    }
    byCode.set(code, [...sameCode, checked]);
  }
  return findings;
}

/**
 * Finds rules that never apply in PRIORITY order, because an earlier rule is always in the
 * way: it does not stack, shares the exclusivity group, or keeps out a rule that does not stack.
 */
function findShadowed(rules: readonly CheckedRule[]): RuleFinding[] {
  const ordered = [...rules].sort((a, b) => comparePriority(a.rule, b.rule));
  return ordered.flatMap((checked, position): RuleFinding[] => {
    const { rule } = checked;
    const report = (blocker: PromoRule, openers: readonly string[] = []): RuleFinding[] => {
      const why = !blocker.stackable
        ? `non-stackable rule ${quote(blocker.id)} runs first and applies to every cart that it could`
        : sharesGroup(blocker)
          ? `rule ${quote(blocker.id)} in the same exclusivity group runs first and applies to every cart that it could`
          : `it does not stack, and rule ${quote(blocker.id)} runs first and applies to every cart that it could`;
      const unless = openers.length > 0 ? `, unless ${openers.map(quote).join(' or ')} applies before both` : '';
      return [
        {
          code: 'SHADOWED_RULE',
          severity: 'WARNING',
          ruleId: rule.id,
          relatedRuleIds: [blocker.id],
          message: `Rule ${quote(rule.id)} can never apply in priority order: ${why}${unless}`,
        },
      ];
    };
    const sharesGroup = (other: PromoRule): boolean =>
      rule.exclusivityGroup !== undefined && other.exclusivityGroup === rule.exclusivityGroup;

    let conditional: RuleFinding[] = [];
    // Stackable rules that would keep a later non-stackable rule out, and let this one in
    const openers: CheckedRule[] = [];
    let alwaysOpen = false;
    for (const earlier of ordered.slice(0, position)) {
      const { rule: other } = earlier;
      const blocks = !other.stackable || !rule.stackable || sharesGroup(other);
      if (blocks && covers(earlier, checked)) {
        if (other.stackable || !rule.stackable || openers.length === 0) {
          return report(other);
        }
        if (conditional.length === 0 && !alwaysOpen) {
          conditional = report(other, openers.map((opener) => opener.rule.id));
        }
      }
      if (other.stackable && !sharesGroup(other) && overlaps(earlier, checked)) {
        openers.push(earlier);
        alwaysOpen ||= covers(earlier, checked);
      }
    }
    return conditional;
  });
}

function findCurrencyMismatch(
  { rule, markets, allowedCurrencies }: CheckedRule,
  currencyOf: (market: string) => CurrencyCode | undefined,
  listedCurrencies: readonly CurrencyCode[],
): RuleFinding[] {
  const report = (message: string): RuleFinding[] => [
    { code: 'CURRENCY_MISMATCH', severity: 'WARNING', ruleId: rule.id, relatedRuleIds: [], message },
  ];
  if (allowedCurrencies.length === 0) {
    return report(`Rule ${quote(rule.id)} has amounts in more than one currency, so it can never apply`);
  }
  if (
    markets === undefined &&
    listedCurrencies.length > 0 &&
    !allowedCurrencies.some((currency) => listedCurrencies.includes(currency))
  ) {
    return report(
      `Rule ${quote(rule.id)} has amounts in ${allowedCurrencies.join(', ')}, which none of the listed markets uses`,
    );
  }
  const mismatched = (markets ?? []).flatMap((market) => {
    const currency = currencyOf(market);
    return currency !== undefined && !allowedCurrencies.includes(currency) ? [`${market} (${currency})`] : [];
  });
  return mismatched.length > 0
    ? report(
        `Rule ${quote(rule.id)} has amounts in ${allowedCurrencies.join(', ')}, so it can never apply in ${mismatched.join(', ')}`,
      )
    : [];
}

/**
 * Looks for likely mistakes in a rule set, without a cart. It throws a DomainValidationError
 * for rules that calculate() would refuse.
 */
export function checkRules(input: RuleCheckInput): RuleFinding[] {
  const { marketCurrencies = {} } = input;
  const asOfMs = input.asOf !== undefined ? parseIsoTimestamp(input.asOf, 'asOf') : Number.NEGATIVE_INFINITY;
  const limited = new Set(input.limitedRuleIds);
  const currencyOf = (market: string): CurrencyCode | undefined =>
    Object.hasOwn(marketCurrencies, market) ? marketCurrencies[market] : undefined;

  const inverted: RuleFinding[] = [];
  const current: CheckedRule[] = [];
  for (const rule of normalizeRules(input.rules)) {
    const startsMs = rule.startsAt !== undefined ? Date.parse(rule.startsAt) : Number.NEGATIVE_INFINITY;
    const endsMs = rule.endsAt !== undefined ? Date.parse(rule.endsAt) : Number.POSITIVE_INFINITY;
    if (startsMs >= endsMs) {
      inverted.push({
        code: 'INVERTED_SCHEDULE',
        severity: 'ERROR',
        ruleId: rule.id,
        relatedRuleIds: [],
        message: `Rule ${quote(rule.id)} starts at ${rule.startsAt}, which is not before it ends at ${rule.endsAt}`,
      });
      continue;
    }
    if (endsMs < asOfMs) {
      continue;
    }
    const markets = rule.markets?.length ? rule.markets : undefined;
    const allowedCurrencies = CURRENCY_CODES.filter((currency) => getRuleCurrencyMismatch(rule, currency) === null);
    const marketsUse = markets?.map(currencyOf);
    current.push({
      rule,
      startsMs: Math.max(startsMs, asOfMs),
      endsMs,
      code: rule.code !== undefined ? normalizeCode(rule.code) : undefined,
      markets,
      allowedCurrencies,
      cartCurrencies:
        marketsUse === undefined || marketsUse.includes(undefined)
          ? allowedCurrencies
          : allowedCurrencies.filter((currency) => marketsUse.includes(currency)),
      limited: limited.has(rule.id),
    });
  }

  // A rule that no cart can use is reported for its currency, and cannot affect the others
  const usable = current.filter(({ cartCurrencies }) => cartCurrencies.length > 0);
  return [
    ...inverted,
    ...current.flatMap((checked) => findCurrencyMismatch(checked, currencyOf, Object.values(marketCurrencies))),
    ...findDuplicateCodes(usable),
    ...findShadowed(usable),
  ];
}
