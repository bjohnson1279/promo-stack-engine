import { createHash } from 'node:crypto';
import { Decimal } from 'decimal.js';
import { prorateLargestRemainder } from './prorate.js';
import {
  DomainValidationError,
  type AuditEntry,
  type CartItem,
  type CurrencyCode,
  type CustomerConditions,
  type CustomerDetails,
  type EarnedGift,
  type GiftDelta,
  type ItemSelector,
  type LineItemAdjustment,
  type LineItemDiffDelta,
  type Money,
  type PromoDiffResult,
  type PromoEvaluationInput,
  type PromoEvaluationResult,
  type PromoEffect,
  type PromoRule,
  type PromoSelection,
  type QuantityTier,
  type RejectedPromo,
  type RuleDiscount,
} from './types.js';

const ZERO = new Decimal(0);
const HUNDRED = new Decimal(100);
/** BEST_DEAL compares every rule combination up to this many, whatever the size of the cart. */
const ALWAYS_COMPARED_COMBINATIONS = 256;

function compareAscii(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** The order in which rules apply. */
export function comparePriority(a: PromoRule, b: PromoRule): number {
  return a.priority - b.priority || compareAscii(a.id, b.id);
}

function compareLines(a: { sku: string; lineId: string }, b: { sku: string; lineId: string }): number {
  return compareAscii(a.sku, b.sku) || compareAscii(a.lineId, b.lineId);
}

function toMoney(value: Decimal, currency: CurrencyCode): Money {
  const quantized = value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const normalized = quantized.isZero() ? ZERO : quantized;
  return {
    amount: normalized.toFixed(2),
    currency,
  };
}

function parseNonNegativeDecimal(raw: string, fieldName: string): Decimal {
  let parsed: Decimal;
  try {
    parsed = new Decimal(raw);
  } catch {
    throw new DomainValidationError(`Invalid decimal value for ${fieldName}: "${raw}"`);
  }
  if (!parsed.isFinite() || parsed.isNegative()) {
    throw new DomainValidationError(`${fieldName} must be a non-negative finite number`);
  }
  return parsed;
}

function parsePercentage(raw: string, fieldName: string): Decimal {
  const value = parseNonNegativeDecimal(raw, fieldName);
  if (value.gt(HUNDRED)) {
    throw new DomainValidationError(`${fieldName} must be between 0 and 100`);
  }
  return value;
}

export function parseIsoTimestamp(raw: string, fieldName: string): number {
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) {
    throw new DomainValidationError(`Invalid ISO-8601 timestamp for ${fieldName}: "${raw}"`);
  }
  return ms;
}

export function normalizeCode(code: string): string {
  return code.trim().toUpperCase();
}

function normalizeCodes(codes: readonly string[] | undefined): string[] {
  const unique = new Set((codes ?? []).map(normalizeCode).filter((code) => code !== ''));
  return [...unique].sort(compareAscii);
}

/** Drops empty details, and sorts segments so their order never matters. */
function normalizeCustomer(customer: CustomerDetails | undefined): CustomerDetails {
  const segments = [...new Set(customer?.segments ?? [])].sort(compareAscii);
  return {
    ...(customer?.isFirstOrder !== undefined ? { isFirstOrder: customer.isFirstOrder } : {}),
    ...(segments.length > 0 ? { segments } : {}),
    ...(customer?.loyaltyTier !== undefined ? { loyaltyTier: customer.loyaltyTier } : {}),
  };
}

function validateCustomerConditions(conditions: CustomerConditions, fieldName: string): void {
  const lists = [conditions.segments, conditions.loyaltyTiers].filter((list) => list !== undefined);
  if (!conditions.firstOrderOnly && lists.length === 0) {
    throw new DomainValidationError(`${fieldName} must set at least one condition`);
  }
  if (lists.some((list) => list.length === 0 || list.some((value) => !value.trim()))) {
    throw new DomainValidationError(`${fieldName} lists must hold at least one value, and no empty values`);
  }
}

/** Describes the first condition the customer does not meet, or returns null when all are met. */
function getUnmetCustomerCondition(
  { firstOrderOnly, segments, loyaltyTiers }: CustomerConditions,
  customer: CustomerDetails,
): string | null {
  if (firstOrderOnly && customer.isFirstOrder !== true) {
    return "the customer's first order";
  }
  if (segments !== undefined && !segments.some((segment) => customer.segments?.includes(segment))) {
    return `customers in segments [${segments.join(', ')}]`;
  }
  if (
    loyaltyTiers !== undefined &&
    (customer.loyaltyTier === undefined || !loyaltyTiers.includes(customer.loyaltyTier))
  ) {
    return `customers in loyalty tiers [${loyaltyTiers.join(', ')}]`;
  }
  return null;
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    const keys = Object.keys(record).sort(compareAscii);
    for (const key of keys) {
      const prop = record[key];
      if (prop !== undefined) {
        sorted[key] = canonicalizeValue(prop);
      }
    }
    return sorted;
  }
  return value;
}

function computeEvaluationId(
  market: string,
  currency: CurrencyCode,
  asOf: string,
  shippingCost: Money,
  normalizedItems: readonly CartItem[],
  codes: readonly string[],
  customer: CustomerDetails,
  selection: PromoSelection,
  sortedRules: readonly PromoRule[],
): string {
  const canonicalPayload = canonicalizeValue({
    market,
    currency,
    asOf,
    shippingCost,
    items: normalizedItems,
    // Omitted when empty so evaluations without codes keep their existing IDs
    ...(codes.length > 0 ? { codes } : {}),
    ...(Object.keys(customer).length > 0 ? { customer } : {}),
    // Likewise omitted for the default
    ...(selection !== 'PRIORITY' ? { selection } : {}),
    rules: sortedRules,
  });
  return createHash('sha256')
    .update(JSON.stringify(canonicalPayload))
    .digest('hex');
}

interface WorkingLineItem {
  readonly lineId: string;
  readonly sku: string;
  readonly category?: string;
  readonly tags?: readonly string[];
  readonly quantity: number;
  readonly originalSubtotal: Decimal;
  readonly listPrice: Decimal;
  remainingSubtotal: Decimal;
  totalDiscount: Decimal;
  /** Units not yet used by a BOGO or bundle rule. */
  offerUnitsLeft: number;
  /** Current value of those units, net of the other discounts applied so far. */
  offerUnitsLeftValue: Decimal;
  /** Units that a BOGO or bundle rule made free. */
  freeUnits: number;
  readonly appliedRuleIds: string[];
}

function validateSelector(selector: ItemSelector, fieldName: string): void {
  const values = [
    ...(selector.skus ?? []),
    ...(selector.categories ?? []),
    ...(selector.tags ?? []),
  ];
  if (values.length === 0) {
    throw new DomainValidationError(`${fieldName} must list at least one SKU, category, or tag`);
  }
  if (values.some((value) => !value.trim())) {
    throw new DomainValidationError(`${fieldName} values must be non-empty`);
  }
}

function matchesSelector(line: WorkingLineItem, selector: ItemSelector): boolean {
  return (
    (selector.skus?.includes(line.sku) ?? false) ||
    (line.category !== undefined && (selector.categories?.includes(line.category) ?? false)) ||
    (line.tags?.some((tag) => selector.tags?.includes(tag)) ?? false)
  );
}

function isInScope(line: WorkingLineItem, rule: PromoRule): boolean {
  return (
    (rule.appliesTo === undefined || matchesSelector(line, rule.appliesTo)) &&
    (rule.excludes === undefined || !matchesSelector(line, rule.excludes))
  );
}

/** The lines whose units count toward a BOGO_ANY or BUNDLE_ANY rule. A gift listed at 0.00 does not. */
function paidLinesInScope<T extends WorkingLineItem>(lines: readonly T[], rule: PromoRule): T[] {
  return lines.filter((line) => isPaid(line) && isInScope(line, rule));
}

const isPaid = (line: WorkingLineItem): boolean => line.originalSubtotal.gt(ZERO);

/** The lines that count toward an offer on one SKU. A gift at 0.00 next to paid units of the same SKU does not. */
function linesOfSku<T extends WorkingLineItem>(lines: readonly T[], sku: string): T[] {
  const matching = lines.filter((line) => line.sku === sku);
  const paid = matching.filter(isPaid);
  return paid.length > 0 ? paid : matching;
}

const countUnitsLeft = (lines: readonly WorkingLineItem[]): number =>
  lines.reduce((sum, line) => sum + line.offerUnitsLeft, 0);

/** The order in which units go into a bundle, so that different prices save the shopper the most. */
const sortDearestFirst = <T extends WorkingLineItem>(lines: readonly T[]): T[] =>
  [...lines].sort((a, b) => b.listPrice.cmp(a.listPrice) || compareLines(a, b));

/** Picks units for bundles from lines in the order given, after passing over the first `skip` units. */
function pickUnits<T extends WorkingLineItem>(
  lines: readonly T[],
  units: number,
  skip = 0,
): { line: T; units: number }[] {
  const picks: { line: T; units: number }[] = [];
  let toSkip = skip;
  let left = units;
  for (const line of lines) {
    const skipped = Math.min(toSkip, line.offerUnitsLeft);
    const picked = Math.min(left, line.offerUnitsLeft - skipped);
    toSkip -= skipped;
    left -= picked;
    if (picked > 0) {
      picks.push({ line, units: picked });
    }
  }
  return picks;
}

/** The largest number from 1 to `max` that passes, or 0. Every number below one that passes must pass too. */
function findLargest(max: number, passes: (count: number) => boolean): number {
  let low = 0;
  let high = max;
  while (low < high) {
    const middle = low + Math.ceil((high - low) / 2);
    if (passes(middle)) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return low;
}

/**
 * Picks the units for a BOGO rule: the lowest list prices are discounted, and the
 * next lowest are the bought ones, which leaves the dearest units for later offers.
 * List prices keep the choice the same whichever other discounts have already run.
 */
function pickCheapestUnits(
  lines: readonly WorkingLineItem[],
  getUnits: number,
  buyUnits: number,
): { line: WorkingLineItem; getUnits: number; buyUnits: number }[] {
  const cheapestFirst = [...lines].sort(
    (a, b) => a.listPrice.cmp(b.listPrice) || compareLines(a, b),
  );
  let getLeft = getUnits;
  let buyLeft = buyUnits;
  return cheapestFirst.map((line) => {
    const get = Math.min(getLeft, line.offerUnitsLeft);
    const buy = Math.min(buyLeft, line.offerUnitsLeft - get);
    getLeft -= get;
    buyLeft -= buy;
    return { line, getUnits: get, buyUnits: buy };
  });
}

function validateMaxPerOrder(maxPerOrder: number | undefined, fieldName: string): void {
  if (maxPerOrder !== undefined && (!Number.isInteger(maxPerOrder) || maxPerOrder <= 0)) {
    throw new DomainValidationError(`${fieldName} must be a positive integer`);
  }
}

function validateTierOrder(thresholds: readonly Decimal[], fieldName: string): void {
  if (thresholds.length === 0) {
    throw new DomainValidationError(`${fieldName} must list at least one tier`);
  }
  if (thresholds.some((threshold, i) => i > 0 && threshold.lte(thresholds[i - 1]!))) {
    throw new DomainValidationError(`${fieldName} must be in ascending threshold order, without duplicates`);
  }
}

function validateQuantityTier(tier: QuantityTier, fieldName: string): void {
  if (!Number.isInteger(tier.minQuantity) || tier.minQuantity <= 0) {
    throw new DomainValidationError(`${fieldName}.minQuantity must be a positive integer`);
  }
  if ((tier.percent === undefined) === (tier.unitPrice === undefined)) {
    throw new DomainValidationError(`${fieldName} must set either percent or unitPrice`);
  }
  if (tier.percent !== undefined) {
    parsePercentage(tier.percent, `${fieldName}.percent`);
  } else {
    parseNonNegativeDecimal(tier.unitPrice.amount, `${fieldName}.unitPrice.amount`);
  }
}

/** What a quantity tier takes off a line, given the discounts already applied to it. */
function quantityTierDiscount(line: WorkingLineItem, tier: QuantityTier): Decimal {
  if (tier.percent !== undefined) {
    return line.remainingSubtotal
      .mul(tier.percent)
      .div(HUNDRED)
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  }
  // Lowers what is left in the ratio of tier price to list price, so a stacked
  // discount is worth the same whether it runs before or after this one
  const tierSubtotal = new Decimal(tier.unitPrice.amount).mul(line.quantity);
  return line.remainingSubtotal.minus(
    line.remainingSubtotal
      .mul(tierSubtotal)
      .div(line.originalSubtotal)
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP),
  );
}

function consumeOfferUnits(line: WorkingLineItem, units: number): void {
  const unitsLeft = line.offerUnitsLeft - units;
  line.offerUnitsLeftValue = line.offerUnitsLeftValue.mul(unitsLeft).div(line.offerUnitsLeft);
  line.offerUnitsLeft = unitsLeft;
}

/**
 * What `amount` off each unit is worth on a line. No unit goes below zero, so units
 * that are already free earn nothing. Units already used by an offer are kept apart
 * from the rest, because the two can have different prices by now.
 */
function fixedPerUnitDiscount(
  line: WorkingLineItem,
  amount: Decimal,
): { total: Decimal; onOfferUnitsLeft: Decimal } {
  const onOfferUnitsLeft = Decimal.min(amount.mul(line.offerUnitsLeft), line.offerUnitsLeftValue);
  const usedPaidUnits = line.quantity - line.offerUnitsLeft - line.freeUnits;
  const usedValue = Decimal.max(ZERO, line.remainingSubtotal.minus(line.offerUnitsLeftValue));
  const total = onOfferUnitsLeft
    .plus(Decimal.min(amount.mul(usedPaidUnits), usedValue))
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return { total: Decimal.min(total, line.remainingSubtotal), onOfferUnitsLeft };
}

type ShippingEffect = Extract<
  PromoEffect,
  { type: 'FREE_SHIPPING' | 'FIXED_OFF_SHIPPING' | 'PERCENT_OFF_SHIPPING' }
>;

/** What a shipping effect takes off the shipping that is left to pay, and how the audit trail names it. */
function shippingDiscount(
  effect: ShippingEffect,
  remainingShipping: Decimal,
): { discount: Decimal; label: string } {
  if (effect.type === 'FREE_SHIPPING') {
    return { discount: remainingShipping, label: 'free shipping' };
  }
  let discount: Decimal;
  let label: string;
  if (effect.type === 'FIXED_OFF_SHIPPING') {
    discount = new Decimal(effect.amount.amount);
    label = 'fixed amount off shipping';
  } else {
    discount = remainingShipping.mul(effect.percent).div(HUNDRED);
    if (effect.maxDiscount !== undefined) {
      discount = Decimal.min(discount, effect.maxDiscount.amount);
    }
    label = `${effect.percent}% off shipping`;
  }
  return {
    discount: Decimal.min(discount.toDecimalPlaces(2, Decimal.ROUND_HALF_UP), remainingShipping),
    label,
  };
}

/** Checks every rule on its own, and returns them in order of ID. */
export function normalizeRules(rules: readonly PromoRule[]): PromoRule[] {
  // Ordered by ID for canonical hashing
  const seenRuleIds = new Set<string>();
  const canonicalRules = [...rules].sort((a, b) => compareAscii(a.id, b.id));
  for (const rule of canonicalRules) {
    if (!rule.id.trim()) {
      throw new DomainValidationError('Promo rule id must be non-empty');
    }
    if (seenRuleIds.has(rule.id)) {
      throw new DomainValidationError(`Duplicate promo rule id: "${rule.id}"`);
    }
    seenRuleIds.add(rule.id);

    if (rule.startsAt !== undefined) {
      parseIsoTimestamp(rule.startsAt, `rules[${rule.id}].startsAt`);
    }
    if (rule.endsAt !== undefined) {
      parseIsoTimestamp(rule.endsAt, `rules[${rule.id}].endsAt`);
    }
    if (rule.minSubtotal !== undefined) {
      parseNonNegativeDecimal(rule.minSubtotal.amount, `rules[${rule.id}].minSubtotal.amount`);
    }
    if (rule.customerConditions !== undefined) {
      validateCustomerConditions(rule.customerConditions, `rules[${rule.id}].customerConditions`);
    }
    if (rule.appliesTo !== undefined) {
      validateSelector(rule.appliesTo, `rules[${rule.id}].appliesTo`);
    }
    if (rule.excludes !== undefined) {
      validateSelector(rule.excludes, `rules[${rule.id}].excludes`);
    }

    switch (rule.effect.type) {
      case 'PERCENT_OFF_ORDER':
      case 'PERCENT_OFF_SHIPPING':
        parsePercentage(rule.effect.percent, `rules[${rule.id}].effect.percent`);
        if (rule.effect.maxDiscount !== undefined) {
          parseNonNegativeDecimal(
            rule.effect.maxDiscount.amount,
            `rules[${rule.id}].effect.maxDiscount.amount`,
          );
        }
        break;
      case 'FIXED_OFF_ORDER':
      case 'FIXED_OFF_SHIPPING':
        parseNonNegativeDecimal(rule.effect.amount.amount, `rules[${rule.id}].effect.amount.amount`);
        break;
      case 'PERCENT_OFF_SKU':
        parsePercentage(rule.effect.percent, `rules[${rule.id}].effect.percent`);
        if (rule.effect.maxDiscount !== undefined) {
          parseNonNegativeDecimal(
            rule.effect.maxDiscount.amount,
            `rules[${rule.id}].effect.maxDiscount.amount`,
          );
        }
        break;
      case 'FIXED_OFF_SKU':
        parseNonNegativeDecimal(rule.effect.amount.amount, `rules[${rule.id}].effect.amount.amount`);
        if (rule.effect.maxDiscount !== undefined) {
          parseNonNegativeDecimal(
            rule.effect.maxDiscount.amount,
            `rules[${rule.id}].effect.maxDiscount.amount`,
          );
        }
        break;
      case 'BUNDLE': {
        const field = `rules[${rule.id}].effect.items`;
        if (rule.effect.items.length === 0) {
          throw new DomainValidationError(`${field} must list at least one item`);
        }
        if (new Set(rule.effect.items.map(({ sku }) => sku)).size < rule.effect.items.length) {
          throw new DomainValidationError(`${field} must list each SKU only once`);
        }
        if (rule.effect.items.some(({ quantity }) => !Number.isInteger(quantity) || quantity <= 0)) {
          throw new DomainValidationError(`${field} quantities must be positive integers`);
        }
        parseNonNegativeDecimal(rule.effect.price.amount, `rules[${rule.id}].effect.price.amount`);
        break;
      }
      case 'BUNDLE_ANY':
        if (!Number.isInteger(rule.effect.quantity) || rule.effect.quantity <= 0) {
          throw new DomainValidationError(`rules[${rule.id}].effect.quantity must be a positive integer`);
        }
        validateMaxPerOrder(rule.effect.maxPerOrder, `rules[${rule.id}].effect.maxPerOrder`);
        parseNonNegativeDecimal(rule.effect.price.amount, `rules[${rule.id}].effect.price.amount`);
        break;
      case 'BOGO':
      case 'BOGO_ANY':
        if (!Number.isInteger(rule.effect.buyQuantity) || rule.effect.buyQuantity <= 0) {
          throw new DomainValidationError(`rules[${rule.id}].effect.buyQuantity must be a positive integer`);
        }
        if (!Number.isInteger(rule.effect.getQuantity) || rule.effect.getQuantity <= 0) {
          throw new DomainValidationError(`rules[${rule.id}].effect.getQuantity must be a positive integer`);
        }
        if (rule.effect.discountPercent !== undefined) {
          parsePercentage(rule.effect.discountPercent, `rules[${rule.id}].effect.discountPercent`);
        }
        if (rule.effect.type === 'BOGO_ANY') {
          validateMaxPerOrder(rule.effect.maxPerOrder, `rules[${rule.id}].effect.maxPerOrder`);
        }
        break;
      case 'TIERED_SPEND': {
        const field = `rules[${rule.id}].effect.tiers`;
        const thresholds = rule.effect.tiers.map((tier, i) => {
          parsePercentage(tier.percent, `${field}[${i}].percent`);
          return parseNonNegativeDecimal(tier.minSubtotal.amount, `${field}[${i}].minSubtotal.amount`);
        });
        validateTierOrder(thresholds, field);
        break;
      }
      case 'TIERED_QUANTITY': {
        const field = `rules[${rule.id}].effect.tiers`;
        rule.effect.tiers.forEach((tier, i) => validateQuantityTier(tier, `${field}[${i}]`));
        validateTierOrder(rule.effect.tiers.map((tier) => new Decimal(tier.minQuantity)), field);
        break;
      }
      case 'FREE_GIFT':
        if (!rule.effect.sku.trim()) {
          throw new DomainValidationError(`rules[${rule.id}].effect.sku must be non-empty`);
        }
        if (!Number.isInteger(rule.effect.quantity) || rule.effect.quantity <= 0) {
          throw new DomainValidationError(`rules[${rule.id}].effect.quantity must be a positive integer`);
        }
        if (rule.effect.value !== undefined) {
          parseNonNegativeDecimal(rule.effect.value.amount, `rules[${rule.id}].effect.value.amount`);
        }
        break;
      case 'FREE_SHIPPING':
        break;
    }
  }

  return canonicalRules;
}

function validateAndNormalizeInput(input: PromoEvaluationInput): {
  asOfMs: number;
  shippingCost: Decimal;
  normalizedItems: CartItem[];
  workingLines: WorkingLineItem[];
  canonicalRules: PromoRule[];
} {
  if (!input.market.trim()) {
    throw new DomainValidationError('market must be a non-empty string');
  }

  const asOfMs = parseIsoTimestamp(input.asOf, 'asOf');

  if (input.shippingCost.currency !== input.currency) {
    throw new DomainValidationError(
      `shippingCost currency (${input.shippingCost.currency}) must match cart currency (${input.currency})`,
    );
  }
  const shippingCost = parseNonNegativeDecimal(input.shippingCost.amount, 'shippingCost.amount');

  // Sort items by SKU, then line, ascending for strict input-order invariance
  const sortedRawItems = input.items
    .map((item) => ({ ...item, lineId: item.lineId ?? item.sku }))
    .sort(compareLines);
  const seenLineIds = new Set<string>();
  const normalizedItems: CartItem[] = [];
  const workingLines: WorkingLineItem[] = [];

  for (const item of sortedRawItems) {
    if (!item.sku.trim()) {
      throw new DomainValidationError('Cart item sku must be non-empty');
    }
    if (!item.lineId.trim()) {
      throw new DomainValidationError(`Cart item "${item.sku}" lineId must be non-empty`);
    }
    if (seenLineIds.has(item.lineId)) {
      throw new DomainValidationError(
        `Duplicate cart line "${item.lineId}". Lines with the same SKU each need their own lineId`,
      );
    }
    seenLineIds.add(item.lineId);

    if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
      throw new DomainValidationError(`Cart item "${item.sku}" quantity must be a positive integer`);
    }
    if (item.unitPrice.currency !== input.currency) {
      throw new DomainValidationError(
        `Cart item "${item.sku}" currency (${item.unitPrice.currency}) must match cart currency (${input.currency})`,
      );
    }

    const unitPrice = parseNonNegativeDecimal(item.unitPrice.amount, `items[${item.sku}].unitPrice.amount`);
    const originalSubtotal = unitPrice
      .mul(item.quantity)
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

    const normalizedItem: CartItem = {
      // Omitted when it is the default, so evaluations without line IDs keep their existing IDs
      ...(item.lineId !== item.sku ? { lineId: item.lineId } : {}),
      sku: item.sku,
      quantity: item.quantity,
      // In full, because prices may have fractions of a cent and the line total depends on them
      unitPrice: {
        amount: unitPrice.toFixed(Math.max(2, unitPrice.decimalPlaces())),
        currency: input.currency,
      },
      ...(item.category !== undefined ? { category: item.category } : {}),
      ...(item.tags !== undefined ? { tags: [...item.tags].sort(compareAscii) } : {}),
    };
    normalizedItems.push(normalizedItem);

    workingLines.push({
      lineId: item.lineId,
      sku: item.sku,
      ...(item.category !== undefined ? { category: item.category } : {}),
      ...(item.tags !== undefined ? { tags: item.tags } : {}),
      quantity: item.quantity,
      originalSubtotal,
      listPrice: originalSubtotal.div(item.quantity),
      remainingSubtotal: originalSubtotal,
      totalDiscount: ZERO,
      offerUnitsLeft: item.quantity,
      offerUnitsLeftValue: unitPrice.mul(item.quantity),
      freeUnits: 0,
      appliedRuleIds: [],
    });
  }

  const canonicalRules = normalizeRules(input.rules);

  return {
    asOfMs,
    shippingCost,
    normalizedItems,
    workingLines,
    canonicalRules,
  };
}

export function getRuleCurrencyMismatch(rule: PromoRule, cartCurrency: CurrencyCode): string | null {
  if (rule.minSubtotal !== undefined && rule.minSubtotal.currency !== cartCurrency) {
    return `minSubtotal currency ${rule.minSubtotal.currency} does not match cart currency ${cartCurrency}`;
  }
  switch (rule.effect.type) {
    case 'PERCENT_OFF_ORDER':
    case 'PERCENT_OFF_SKU':
    case 'PERCENT_OFF_SHIPPING':
      if (rule.effect.maxDiscount !== undefined && rule.effect.maxDiscount.currency !== cartCurrency) {
        return `maxDiscount currency ${rule.effect.maxDiscount.currency} does not match cart currency ${cartCurrency}`;
      }
      return null;
    case 'FIXED_OFF_SKU': {
      const mismatch = [rule.effect.amount, rule.effect.maxDiscount].find(
        (money) => money !== undefined && money.currency !== cartCurrency,
      );
      return mismatch !== undefined
        ? `effect currency ${mismatch.currency} does not match cart currency ${cartCurrency}`
        : null;
    }
    case 'BUNDLE':
    case 'BUNDLE_ANY':
      return rule.effect.price.currency !== cartCurrency
        ? `bundle price currency ${rule.effect.price.currency} does not match cart currency ${cartCurrency}`
        : null;
    case 'FIXED_OFF_ORDER':
    case 'FIXED_OFF_SHIPPING':
      if (rule.effect.amount.currency !== cartCurrency) {
        return `effect amount currency ${rule.effect.amount.currency} does not match cart currency ${cartCurrency}`;
      }
      return null;
    case 'TIERED_SPEND':
    case 'TIERED_QUANTITY': {
      const prices = rule.effect.tiers.map((tier) => ('minSubtotal' in tier ? tier.minSubtotal : tier.unitPrice));
      const mismatch = prices.find((price) => price !== undefined && price.currency !== cartCurrency);
      return mismatch !== undefined
        ? `tier currency ${mismatch.currency} does not match cart currency ${cartCurrency}`
        : null;
    }
    case 'FREE_GIFT':
      return rule.effect.value !== undefined && rule.effect.value.currency !== cartCurrency
        ? `gift value currency ${rule.effect.value.currency} does not match cart currency ${cartCurrency}`
        : null;
    case 'BOGO':
    case 'BOGO_ANY':
    case 'FREE_SHIPPING':
      return null;
  }
}

/** Where an evaluation stands after some of its rules. */
interface AppliedRules {
  readonly workingLines: readonly WorkingLineItem[];
  readonly appliedRuleIds: readonly string[];
  readonly remainingShipping: Decimal;
  /** Money off items and shipping so far. */
  readonly totalDiscount: Decimal;
  readonly ruleDiscounts: readonly RuleDiscount[];
  readonly earnedGifts: readonly EarnedGift[];
  readonly rejectedPromos: readonly RejectedPromo[];
  readonly auditTrail: readonly AuditEntry[];
  /** The rule that claimed each exclusivity group. */
  readonly claimedGroups: ReadonlyMap<string, string>;
  readonly lockedByNonStackableId: string | null;
  readonly tracking: Tracking;
}

/** Details that a trial run can leave out, because nobody reads them. They change no discount. */
interface Tracking {
  /** The share of each SKU, for the audit trail. */
  readonly allocations: boolean;
  /** The value of the units not yet in an offer. Only the effects in UNIT_VALUE_EFFECTS read it. */
  readonly unitValues: boolean;
}

/** These price single units, and keep the unit values up to date themselves. */
const UNIT_VALUE_EFFECTS: readonly PromoEffect['type'][] = [
  'BOGO',
  'BOGO_ANY',
  'BUNDLE',
  'BUNDLE_ANY',
  'FIXED_OFF_SKU',
];

function noRulesApplied(
  cartLines: readonly WorkingLineItem[],
  shippingCost: Decimal,
  tracking: Tracking = { allocations: true, unitValues: true },
): AppliedRules {
  return {
    tracking,
    workingLines: cartLines,
    appliedRuleIds: [],
    remainingShipping: shippingCost,
    totalDiscount: ZERO,
    ruleDiscounts: [],
    earnedGifts: [],
    rejectedPromos: [],
    auditTrail: [],
    claimedGroups: new Map(),
    lockedByNonStackableId: null,
  };
}

/** The rule combination that BEST_DEAL selection chose over the priority outcome. */
interface BestDealPlan {
  readonly allowedRuleIds: ReadonlySet<string>;
  readonly appliedRuleIds: readonly string[];
  /** Total discount plus the stated value of the gifts. */
  readonly saving: Decimal;
  readonly prioritySaving: Decimal;
}

/**
 * Stages 3 and 4, per rule in the given order:
 *   MUTUAL_EXCLUSION (exclusivityGroup & stackable enforcement)
 *   PRORATION_APPLY  (effect application)
 * A rule claims its exclusivity only in markApplied, so a rule that produces
 * no discount or gift never blocks a later one.
 *
 * Goes on from `start` without changing it, so BEST_DEAL can try several combinations.
 */
function applyRules(
  rules: readonly PromoRule[],
  start: AppliedRules,
  currency: CurrencyCode,
  plan?: BestDealPlan,
): AppliedRules {
  const workingLines = start.workingLines.map((line) => ({ ...line, appliedRuleIds: [...line.appliedRuleIds] }));
  const rejectedPromos = [...start.rejectedPromos];
  const auditTrail = [...start.auditTrail];
  const appliedRuleIds = [...start.appliedRuleIds];
  const ruleDiscounts = [...start.ruleDiscounts];
  const earnedGifts = [...start.earnedGifts];
  const claimedGroups = new Map(start.claimedGroups);
  const { tracking } = start;
  let { remainingShipping, totalDiscount, lockedByNonStackableId } = start;

  const applySkuAllocations = (
    rule: PromoRule,
    allocations: Map<string, Decimal>,
  ): { appliedTotal: Decimal; allocationRecord: Record<string, Money> } => {
    let appliedTotal = ZERO;
    const totalBySku = new Map<string, Decimal>();

    for (const line of workingLines) {
      const rawAlloc = allocations.get(line.lineId);
      if (rawAlloc === undefined || rawAlloc.lte(ZERO)) {
        continue;
      }
      const clampedAlloc = Decimal.min(rawAlloc, line.remainingSubtotal);
      if (clampedAlloc.gt(ZERO)) {
        if (tracking.unitValues && !UNIT_VALUE_EFFECTS.includes(rule.effect.type)) {
          // Those update the unit values themselves. Any other discount lowers every
          // unit's value by the same proportion
          line.offerUnitsLeftValue = line.offerUnitsLeftValue
            .mul(line.remainingSubtotal.minus(clampedAlloc))
            .div(line.remainingSubtotal);
        }
        line.remainingSubtotal = line.remainingSubtotal.minus(clampedAlloc);
        line.totalDiscount = line.totalDiscount.plus(clampedAlloc);
        line.appliedRuleIds.push(rule.id);
        appliedTotal = appliedTotal.plus(clampedAlloc);
        if (tracking.allocations) {
          totalBySku.set(line.sku, clampedAlloc.plus(totalBySku.get(line.sku) ?? ZERO));
        }
      }
    }

    const allocationRecord = Object.fromEntries(
      [...totalBySku].map(([sku, total]) => [sku, toMoney(total, currency)]),
    );
    return { appliedTotal, allocationRecord };
  };

  const markApplied = (rule: PromoRule, discount: Decimal): void => {
    appliedRuleIds.push(rule.id);
    totalDiscount = totalDiscount.plus(discount);
    ruleDiscounts.push({
      ruleId: rule.id,
      discount: toMoney(discount, currency),
      // Left out rather than 0.00 when no value is stated, so callers can tell the two apart
      ...(rule.effect.type === 'FREE_GIFT' && rule.effect.value !== undefined
        ? { giftValue: toMoney(giftValue(rule), currency) }
        : {}),
    });
    if (rule.exclusivityGroup !== undefined) {
      claimedGroups.set(rule.exclusivityGroup, rule.id);
    }
    if (!rule.stackable) {
      lockedByNonStackableId = rule.id;
    }
  };

  for (const rule of rules) {
    if (plan !== undefined && !plan.allowedRuleIds.has(rule.id)) {
      const winner = rules.find(
        (other) => plan.appliedRuleIds.includes(other.id) && competes(rule, other, workingLines),
      );
      const detail =
        winner !== undefined
          ? `Rule "${rule.id}" conflicts with rule "${winner.id}", which is part of a better deal`
          : `Rule "${rule.id}" would not improve the best deal`;
      rejectedPromos.push({
        ruleId: rule.id,
        reason: winner !== undefined ? 'EXCLUSIVITY_CONFLICT' : 'ZERO_DISCOUNT',
        detail,
        ...(winner !== undefined ? { conflictingRuleId: winner.id } : {}),
      });
      auditTrail.push({ stage: 'MUTUAL_EXCLUSION', ruleId: rule.id, action: 'REJECT', detail });
      continue;
    }

    if (lockedByNonStackableId !== null) {
      const detail = `Rule "${rule.id}" conflicts with higher-priority non-stackable rule "${lockedByNonStackableId}"`;
      rejectedPromos.push({
        ruleId: rule.id,
        reason: 'EXCLUSIVITY_CONFLICT',
        detail,
        conflictingRuleId: lockedByNonStackableId,
      });
      auditTrail.push({ stage: 'MUTUAL_EXCLUSION', ruleId: rule.id, action: 'REJECT', detail });
      continue;
    }

    if (!rule.stackable && appliedRuleIds.length > 0) {
      const firstAppliedId = appliedRuleIds[0]!;
      const detail = `Non-stackable rule "${rule.id}" cannot stack with higher-priority rule "${firstAppliedId}"`;
      rejectedPromos.push({
        ruleId: rule.id,
        reason: 'EXCLUSIVITY_CONFLICT',
        detail,
        conflictingRuleId: firstAppliedId,
      });
      auditTrail.push({ stage: 'MUTUAL_EXCLUSION', ruleId: rule.id, action: 'REJECT', detail });
      continue;
    }

    if (rule.exclusivityGroup !== undefined) {
      const existingWinner = claimedGroups.get(rule.exclusivityGroup);
      if (existingWinner !== undefined) {
        const detail = `Rule "${rule.id}" conflicts with rule "${existingWinner}" in exclusivity group "${rule.exclusivityGroup}"`;
        rejectedPromos.push({
          ruleId: rule.id,
          reason: 'EXCLUSIVITY_CONFLICT',
          detail,
          conflictingRuleId: existingWinner,
        });
        auditTrail.push({ stage: 'MUTUAL_EXCLUSION', ruleId: rule.id, action: 'REJECT', detail });
        continue;
      }
    }

    auditTrail.push({
      stage: 'MUTUAL_EXCLUSION',
      ruleId: rule.id,
      action: 'ACCEPT',
      detail: `Rule "${rule.id}" admitted for application`,
    });

    const effect = rule.effect;
    const scopedLines = workingLines.filter((line) => isInScope(line, rule));

    if ((rule.appliesTo !== undefined || rule.excludes !== undefined) && scopedLines.length === 0) {
      const detail = `No cart items are targeted by rule "${rule.id}"`;
      rejectedPromos.push({ ruleId: rule.id, reason: 'NO_ELIGIBLE_ITEMS', detail });
      auditTrail.push({ stage: 'PRORATION_APPLY', ruleId: rule.id, action: 'SKIP', detail });
      continue;
    }

    if (effect.type === 'PERCENT_OFF_ORDER' || effect.type === 'TIERED_SPEND') {
      let percent: string;
      let maxDiscount: Money | undefined;
      let label: string;
      if (effect.type === 'TIERED_SPEND') {
        // Original prices, so an earlier discount never drops the shopper to a lower tier
        const spend = scopedLines.reduce((sum, line) => sum.plus(line.originalSubtotal), ZERO);
        const tier = effect.tiers.filter(({ minSubtotal }) => spend.gte(minSubtotal.amount)).at(-1);
        if (tier === undefined) {
          const detail = `Spend of ${spend.toFixed(2)} ${currency} is below the first tier of rule "${rule.id}" (${new Decimal(effect.tiers[0]!.minSubtotal.amount).toFixed(2)})`;
          rejectedPromos.push({ ruleId: rule.id, reason: 'TIER_NOT_REACHED', detail });
          auditTrail.push({ stage: 'PRORATION_APPLY', ruleId: rule.id, action: 'SKIP', detail });
          continue;
        }
        percent = tier.percent;
        label = `${percent}% off for spending ${new Decimal(tier.minSubtotal.amount).toFixed(2)} or more`;
      } else {
        percent = effect.percent;
        maxDiscount = effect.maxDiscount;
        label = `${percent}% off order`;
      }

      const eligibleLines = scopedLines.filter((line) => line.remainingSubtotal.gt(ZERO));
      if (eligibleLines.length === 0) {
        const detail = `No remaining positive subtotal for rule "${rule.id}"`;
        rejectedPromos.push({ ruleId: rule.id, reason: 'NO_ELIGIBLE_ITEMS', detail });
        auditTrail.push({ stage: 'PRORATION_APPLY', ruleId: rule.id, action: 'SKIP', detail });
        continue;
      }

      const remainingCartSubtotal = eligibleLines.reduce(
        (sum, line) => sum.plus(line.remainingSubtotal),
        ZERO,
      );
      let rawDiscount = remainingCartSubtotal
        .mul(new Decimal(percent))
        .div(HUNDRED)
        .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

      if (maxDiscount !== undefined) {
        rawDiscount = Decimal.min(rawDiscount, new Decimal(maxDiscount.amount));
      }
      const boundedDiscount = Decimal.min(rawDiscount, remainingCartSubtotal);

      if (boundedDiscount.lte(ZERO)) {
        const detail = `Rule "${rule.id}" produced 0.00 discount`;
        rejectedPromos.push({ ruleId: rule.id, reason: 'ZERO_DISCOUNT', detail });
        auditTrail.push({ stage: 'PRORATION_APPLY', ruleId: rule.id, action: 'SKIP', detail });
        continue;
      }

      const allocations = prorateLargestRemainder(
        boundedDiscount,
        eligibleLines.map((line) => ({ sku: line.sku, lineId: line.lineId, weight: line.remainingSubtotal })),
      );
      const { appliedTotal, allocationRecord } = applySkuAllocations(rule, allocations);

      markApplied(rule, appliedTotal);
      auditTrail.push({
        stage: 'PRORATION_APPLY',
        ruleId: rule.id,
        action: 'APPLY',
        detail: `Applied ${label} (${appliedTotal.toFixed(2)} ${currency})`,
        discountAmount: toMoney(appliedTotal, currency),
        skuAllocations: allocationRecord,
      });
    } else if (effect.type === 'FIXED_OFF_ORDER') {
      const eligibleLines = scopedLines.filter((line) => line.remainingSubtotal.gt(ZERO));
      if (eligibleLines.length === 0) {
        const detail = `No remaining positive subtotal for rule "${rule.id}"`;
        rejectedPromos.push({ ruleId: rule.id, reason: 'NO_ELIGIBLE_ITEMS', detail });
        auditTrail.push({ stage: 'PRORATION_APPLY', ruleId: rule.id, action: 'SKIP', detail });
        continue;
      }

      const remainingCartSubtotal = eligibleLines.reduce(
        (sum, line) => sum.plus(line.remainingSubtotal),
        ZERO,
      );
      const requestedDiscount = new Decimal(effect.amount.amount).toDecimalPlaces(
        2,
        Decimal.ROUND_HALF_UP,
      );
      const boundedDiscount = Decimal.min(requestedDiscount, remainingCartSubtotal);

      if (boundedDiscount.lte(ZERO)) {
        const detail = `Rule "${rule.id}" produced 0.00 discount`;
        rejectedPromos.push({ ruleId: rule.id, reason: 'ZERO_DISCOUNT', detail });
        auditTrail.push({ stage: 'PRORATION_APPLY', ruleId: rule.id, action: 'SKIP', detail });
        continue;
      }

      const allocations = prorateLargestRemainder(
        boundedDiscount,
        eligibleLines.map((line) => ({ sku: line.sku, lineId: line.lineId, weight: line.remainingSubtotal })),
      );
      const { appliedTotal, allocationRecord } = applySkuAllocations(rule, allocations);

      markApplied(rule, appliedTotal);
      auditTrail.push({
        stage: 'PRORATION_APPLY',
        ruleId: rule.id,
        action: 'APPLY',
        detail: `Applied fixed ${appliedTotal.toFixed(2)} ${currency} off order`,
        discountAmount: toMoney(appliedTotal, currency),
        skuAllocations: allocationRecord,
      });
    } else if (effect.type === 'PERCENT_OFF_SKU') {
      const targetSkuSet = new Set(effect.targetSkus);
      const eligibleLines = scopedLines.filter(
        (line) => targetSkuSet.has(line.sku) && line.remainingSubtotal.gt(ZERO),
      );
      if (eligibleLines.length === 0) {
        const detail = `No eligible target SKUs remaining for rule "${rule.id}"`;
        rejectedPromos.push({ ruleId: rule.id, reason: 'NO_ELIGIBLE_ITEMS', detail });
        auditTrail.push({ stage: 'PRORATION_APPLY', ruleId: rule.id, action: 'SKIP', detail });
        continue;
      }

      const targetRemainingSubtotal = eligibleLines.reduce(
        (sum, line) => sum.plus(line.remainingSubtotal),
        ZERO,
      );
      let rawDiscount = targetRemainingSubtotal
        .mul(new Decimal(effect.percent))
        .div(HUNDRED)
        .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

      if (effect.maxDiscount !== undefined) {
        rawDiscount = Decimal.min(rawDiscount, new Decimal(effect.maxDiscount.amount));
      }
      const boundedDiscount = Decimal.min(rawDiscount, targetRemainingSubtotal);

      if (boundedDiscount.lte(ZERO)) {
        const detail = `Rule "${rule.id}" produced 0.00 discount`;
        rejectedPromos.push({ ruleId: rule.id, reason: 'ZERO_DISCOUNT', detail });
        auditTrail.push({ stage: 'PRORATION_APPLY', ruleId: rule.id, action: 'SKIP', detail });
        continue;
      }

      const allocations = prorateLargestRemainder(
        boundedDiscount,
        eligibleLines.map((line) => ({ sku: line.sku, lineId: line.lineId, weight: line.remainingSubtotal })),
      );
      const { appliedTotal, allocationRecord } = applySkuAllocations(rule, allocations);

      markApplied(rule, appliedTotal);
      auditTrail.push({
        stage: 'PRORATION_APPLY',
        ruleId: rule.id,
        action: 'APPLY',
        detail: `Applied ${effect.percent}% off targeted SKUs (${appliedTotal.toFixed(2)} ${currency})`,
        discountAmount: toMoney(appliedTotal, currency),
        skuAllocations: allocationRecord,
      });
    } else if (effect.type === 'FIXED_OFF_SKU') {
      const discounted = scopedLines
        .filter((line) => effect.targetSkus.includes(line.sku) && line.remainingSubtotal.gt(ZERO))
        .map((line) => ({ line, ...fixedPerUnitDiscount(line, new Decimal(effect.amount.amount)) }));
      if (discounted.length === 0) {
        const detail = `No eligible target SKUs remaining for rule "${rule.id}"`;
        rejectedPromos.push({ ruleId: rule.id, reason: 'NO_ELIGIBLE_ITEMS', detail });
        auditTrail.push({ stage: 'PRORATION_APPLY', ruleId: rule.id, action: 'SKIP', detail });
        continue;
      }

      const uncapped = discounted.reduce((sum, { total }) => sum.plus(total), ZERO);
      const cap = new Decimal(effect.maxDiscount?.amount ?? uncapped).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      const boundedDiscount = Decimal.min(uncapped, cap);

      if (boundedDiscount.lte(ZERO)) {
        const detail = `Rule "${rule.id}" produced 0.00 discount`;
        rejectedPromos.push({ ruleId: rule.id, reason: 'ZERO_DISCOUNT', detail });
        auditTrail.push({ stage: 'PRORATION_APPLY', ruleId: rule.id, action: 'SKIP', detail });
        continue;
      }

      const allocations = prorateLargestRemainder(
        boundedDiscount,
        discounted.map(({ line, total }) => ({ sku: line.sku, lineId: line.lineId, weight: total })),
      );
      for (const { line, onOfferUnitsLeft } of discounted) {
        line.offerUnitsLeftValue = line.offerUnitsLeftValue.minus(
          onOfferUnitsLeft.mul(boundedDiscount).div(uncapped),
        );
      }
      const { appliedTotal, allocationRecord } = applySkuAllocations(rule, allocations);

      markApplied(rule, appliedTotal);
      auditTrail.push({
        stage: 'PRORATION_APPLY',
        ruleId: rule.id,
        action: 'APPLY',
        detail: `Applied ${toMoney(new Decimal(effect.amount.amount), currency).amount} ${currency} off each unit of targeted SKUs (${appliedTotal.toFixed(2)} ${currency})`,
        discountAmount: toMoney(appliedTotal, currency),
        skuAllocations: allocationRecord,
      });
    } else if (effect.type === 'BUNDLE' || effect.type === 'BUNDLE_ANY') {
      const parts = (
        effect.type === 'BUNDLE'
          ? effect.items.map(({ sku, quantity }) => ({ lines: linesOfSku(scopedLines, sku), quantity }))
          : [{ lines: paidLinesInScope(scopedLines, rule), quantity: effect.quantity }]
      ).map(({ lines, quantity }) => ({ lines: sortDearestFirst(lines), quantity }));
      const completeSets = Math.min(
        (effect.type === 'BUNDLE_ANY' ? effect.maxPerOrder : undefined) ?? Number.POSITIVE_INFINITY,
        ...parts.map(({ lines, quantity }) => Math.floor(countUnitsLeft(lines) / quantity)),
      );
      if (completeSets === 0) {
        const detail = `The targeted items hold no complete bundle for rule "${rule.id}" among units not already used in another offer`;
        rejectedPromos.push({ ruleId: rule.id, reason: 'NO_ELIGIBLE_ITEMS', detail });
        auditTrail.push({ stage: 'PRORATION_APPLY', ruleId: rule.id, action: 'SKIP', detail });
        continue;
      }

      const pickSets = (count: number, skip = 0) =>
        parts.flatMap(({ lines, quantity }) => pickUnits(lines, quantity * count, quantity * skip));
      const listValueOf = (picks: ReturnType<typeof pickSets>) =>
        picks.reduce((sum, { line, units }) => sum.plus(line.originalSubtotal.mul(units).div(line.quantity)), ZERO);
      const bundlePrice = new Decimal(effect.price.amount);
      // When units have different prices, each further set is worth the same or less, so this
      // stops before a set that costs more than its items
      const bundleCount = parts.every(({ lines }) => lines.length === 1)
        ? completeSets
        : findLargest(completeSets, (count) =>
            listValueOf(pickSets(1, count - 1)).gt(bundlePrice),
          );
      const bundled = pickSets(bundleCount).map(({ line, units }) => ({
        line,
        units,
        currentValue: line.offerUnitsLeftValue.mul(units).div(line.offerUnitsLeft),
      }));
      const listValue = listValueOf(bundled);
      const currentValue = bundled.reduce((sum, part) => sum.plus(part.currentValue), ZERO);
      const saving = listValue.minus(bundlePrice.mul(bundleCount));
      // Lowers what is left in the ratio of bundle price to list price, so a percentage
      // off is worth the same whether it runs before or after this rule
      const discount = saving.gt(ZERO)
        ? currentValue.mul(saving).div(listValue).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
        : ZERO;

      if (discount.lte(ZERO)) {
        const detail = `Rule "${rule.id}" produced 0.00 discount`;
        rejectedPromos.push({ ruleId: rule.id, reason: 'ZERO_DISCOUNT', detail });
        auditTrail.push({ stage: 'PRORATION_APPLY', ruleId: rule.id, action: 'SKIP', detail });
        continue;
      }

      const allocations = prorateLargestRemainder(
        discount,
        bundled.map(({ line, currentValue: weight }) => ({ sku: line.sku, lineId: line.lineId, weight })),
      );
      for (const { line, units } of bundled) {
        consumeOfferUnits(line, units);
        if (bundlePrice.isZero()) {
          line.freeUnits += units;
        }
      }
      const { appliedTotal, allocationRecord } = applySkuAllocations(rule, allocations);

      markApplied(rule, appliedTotal);
      auditTrail.push({
        stage: 'PRORATION_APPLY',
        ruleId: rule.id,
        action: 'APPLY',
        detail: `Applied bundle price (${bundleCount}x at ${bundlePrice.toFixed(2)} ${currency})`,
        discountAmount: toMoney(appliedTotal, currency),
        skuAllocations: allocationRecord,
      });
    } else if (effect.type === 'BOGO' || effect.type === 'BOGO_ANY') {
      let picked: ReturnType<typeof pickCheapestUnits>;
      let getUnits: number;
      let times = '';
      if (effect.type === 'BOGO_ANY' || effect.buySku === effect.getSku) {
        const lines =
          effect.type === 'BOGO_ANY'
            ? paidLinesInScope(scopedLines, rule)
            : scopedLines.filter((line) => line.sku === effect.buySku && line.remainingSubtotal.gt(ZERO));
        const uses = Math.min(
          Math.floor(countUnitsLeft(lines) / (effect.buyQuantity + effect.getQuantity)),
          (effect.type === 'BOGO_ANY' ? effect.maxPerOrder : undefined) ?? Number.POSITIVE_INFINITY,
        );
        getUnits = uses * effect.getQuantity;
        times = effect.type === 'BOGO_ANY' ? `${uses}x ` : '';
        picked = pickCheapestUnits(lines, getUnits, uses * effect.buyQuantity);
      } else {
        // A gift that the caller added at 0.00 was not bought, so it earns nothing
        const buyLines = scopedLines.filter((line) => line.sku === effect.buySku && isPaid(line));
        const getLines = scopedLines.filter((line) => line.sku === effect.getSku && line.remainingSubtotal.gt(ZERO));
        const uses = Math.floor(countUnitsLeft(buyLines) / effect.buyQuantity);
        getUnits = Math.min(countUnitsLeft(getLines), uses * effect.getQuantity);
        const buyUnits = Math.ceil(getUnits / effect.getQuantity) * effect.buyQuantity;
        picked = [...pickCheapestUnits(getLines, getUnits, 0), ...pickCheapestUnits(buyLines, 0, buyUnits)];
      }
      // Each unit can take part in only one offer: a bundle, or a BOGO as a buy or a get unit
      if (getUnits === 0) {
        const detail = `BOGO rule "${rule.id}" quantity threshold not met by paid units of its targeted items that are not already used in another offer`;
        rejectedPromos.push({ ruleId: rule.id, reason: 'NO_ELIGIBLE_ITEMS', detail });
        auditTrail.push({ stage: 'PRORATION_APPLY', ruleId: rule.id, action: 'SKIP', detail });
        continue;
      }

      const discountPercent = new Decimal(effect.discountPercent ?? '100');
      const allocations = new Map<string, Decimal>();
      const discountedLabels: string[] = [];
      for (const { line, getUnits } of picked) {
        if (getUnits > 0) {
          const discount = line.offerUnitsLeftValue
            .mul(getUnits)
            .mul(discountPercent)
            .div(HUNDRED.mul(line.offerUnitsLeft))
            .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
          allocations.set(line.lineId, Decimal.min(discount, line.remainingSubtotal));
          discountedLabels.push(`${getUnits}x ${line.sku}`);
        }
      }

      if ([...allocations.values()].every((discount) => discount.lte(ZERO))) {
        const detail = `Rule "${rule.id}" produced 0.00 discount`;
        rejectedPromos.push({ ruleId: rule.id, reason: 'ZERO_DISCOUNT', detail });
        auditTrail.push({ stage: 'PRORATION_APPLY', ruleId: rule.id, action: 'SKIP', detail });
        continue;
      }

      for (const { line, getUnits, buyUnits } of picked) {
        if (getUnits + buyUnits > 0) {
          consumeOfferUnits(line, getUnits + buyUnits);
        }
        if (discountPercent.eq(HUNDRED)) {
          line.freeUnits += getUnits;
        }
      }
      const { appliedTotal, allocationRecord } = applySkuAllocations(rule, allocations);

      markApplied(rule, appliedTotal);
      auditTrail.push({
        stage: 'PRORATION_APPLY',
        ruleId: rule.id,
        action: 'APPLY',
        detail: `Applied BOGO ${times}(${discountedLabels.join(', ')} at ${discountPercent.toString()}% off)`,
        discountAmount: toMoney(appliedTotal, currency),
        skuAllocations: allocationRecord,
      });
    } else if (effect.type === 'TIERED_QUANTITY') {
      const allocations = new Map<string, Decimal>();
      const tierLabels: string[] = [];
      let anyTierReached = false;
      // A SKU counts over all its lines, except that a gift at 0.00 adds nothing to its paid lines
      const paidUnits = new Map<string, number>();
      for (const { sku, quantity } of scopedLines.filter(isPaid)) {
        paidUnits.set(sku, (paidUnits.get(sku) ?? 0) + quantity);
      }
      for (const line of scopedLines) {
        const quantity = (isPaid(line) ? paidUnits.get(line.sku) : undefined) ?? line.quantity;
        const tier = effect.tiers.filter(({ minQuantity }) => quantity >= minQuantity).at(-1);
        if (tier === undefined) {
          continue;
        }
        anyTierReached = true;
        if (line.remainingSubtotal.lte(ZERO)) {
          continue;
        }
        const discount = quantityTierDiscount(line, tier);
        if (discount.gt(ZERO)) {
          allocations.set(line.lineId, discount);
          tierLabels.push(`${line.quantity}x ${line.sku} at the ${tier.minQuantity}+ tier`);
        }
      }

      if (allocations.size === 0) {
        const detail = anyTierReached
          ? `Rule "${rule.id}" produced 0.00 discount`
          : `No item reaches the first tier of rule "${rule.id}" (${effect.tiers[0]!.minQuantity} units)`;
        const reason = anyTierReached ? 'ZERO_DISCOUNT' : 'TIER_NOT_REACHED';
        rejectedPromos.push({ ruleId: rule.id, reason, detail });
        auditTrail.push({ stage: 'PRORATION_APPLY', ruleId: rule.id, action: 'SKIP', detail });
        continue;
      }

      const { appliedTotal, allocationRecord } = applySkuAllocations(rule, allocations);

      markApplied(rule, appliedTotal);
      auditTrail.push({
        stage: 'PRORATION_APPLY',
        ruleId: rule.id,
        action: 'APPLY',
        detail: `Applied quantity pricing (${tierLabels.join(', ')})`,
        discountAmount: toMoney(appliedTotal, currency),
        skuAllocations: allocationRecord,
      });
    } else if (
      effect.type === 'FREE_SHIPPING' ||
      effect.type === 'FIXED_OFF_SHIPPING' ||
      effect.type === 'PERCENT_OFF_SHIPPING'
    ) {
      const { discount, label } = shippingDiscount(effect, remainingShipping);
      if (discount.lte(ZERO)) {
        const detail = remainingShipping.lte(ZERO)
          ? `Shipping is already 0.00 for rule "${rule.id}"`
          : `Rule "${rule.id}" produced 0.00 discount`;
        rejectedPromos.push({ ruleId: rule.id, reason: 'ZERO_DISCOUNT', detail });
        auditTrail.push({ stage: 'PRORATION_APPLY', ruleId: rule.id, action: 'SKIP', detail });
        continue;
      }

      remainingShipping = remainingShipping.minus(discount);
      markApplied(rule, discount);
      auditTrail.push({
        stage: 'PRORATION_APPLY',
        ruleId: rule.id,
        action: 'APPLY',
        detail: `Applied ${label} (${discount.toFixed(2)} ${currency})`,
        discountAmount: toMoney(discount, currency),
      });
    } else if (effect.type === 'FREE_GIFT') {
      // A gift that the caller already added at 0.00 must not earn itself
      if (!scopedLines.some((line) => line.originalSubtotal.gt(ZERO))) {
        const detail = `No paid cart item earns the gift of rule "${rule.id}"`;
        rejectedPromos.push({ ruleId: rule.id, reason: 'NO_ELIGIBLE_ITEMS', detail });
        auditTrail.push({ stage: 'PRORATION_APPLY', ruleId: rule.id, action: 'SKIP', detail });
        continue;
      }

      earnedGifts.push({ ruleId: rule.id, sku: effect.sku, quantity: effect.quantity });
      markApplied(rule, ZERO);
      auditTrail.push({
        stage: 'PRORATION_APPLY',
        ruleId: rule.id,
        action: 'APPLY',
        detail: `Earned free gift (${effect.quantity}x ${effect.sku})`,
      });
    }
  }

  return {
    workingLines,
    appliedRuleIds,
    remainingShipping,
    totalDiscount,
    ruleDiscounts,
    earnedGifts,
    rejectedPromos,
    auditTrail,
    claimedGroups,
    lockedByNonStackableId,
    tracking,
  };
}

/** The SKUs whose units a rule uses up, so that no other offer can use them. */
function offerSkus(rule: PromoRule, lines: readonly WorkingLineItem[]): string[] {
  const { effect } = rule;
  switch (effect.type) {
    case 'BOGO':
      return [effect.buySku, effect.getSku];
    case 'BOGO_ANY':
    case 'BUNDLE_ANY':
      return paidLinesInScope(lines, rule).map(({ sku }) => sku);
    case 'BUNDLE':
      return effect.items.map(({ sku }) => sku);
    default:
      return [];
  }
}

function sharesOfferSku(a: PromoRule, b: PromoRule, lines: readonly WorkingLineItem[]): boolean {
  const skus = offerSkus(b, lines);
  return offerSkus(a, lines).some((sku) => skus.includes(sku));
}

function sharesGroup(a: PromoRule, b: PromoRule): boolean {
  return a.exclusivityGroup !== undefined && a.exclusivityGroup === b.exclusivityGroup;
}

/** Whether applying one rule can stop the other from applying in full. */
function competes(a: PromoRule, b: PromoRule, lines: readonly WorkingLineItem[]): boolean {
  return !a.stackable || !b.stackable || sharesGroup(a, b) || sharesOfferSku(a, b, lines);
}

/** The stated value of the gift a rule earns, or zero for any other rule. */
function giftValue({ effect }: PromoRule): Decimal {
  return effect.type === 'FREE_GIFT' && effect.value !== undefined
    ? new Decimal(effect.value.amount).mul(effect.quantity)
    : ZERO;
}

/**
 * How many rule combinations BEST_DEAL may try when more than ALWAYS_COMPARED_COMBINATIONS
 * compete. Each costs more in a cart with more lines, so this keeps the time bounded.
 */
function maxCombinationTries(lineCount: number): number {
  return Math.min(1024, Math.max(64, Math.floor(10_000 / Math.max(1, lineCount))));
}

/** At most one of these applies. Null stands for none of them. */
type Slot = readonly (PromoRule | null)[];

/**
 * Finds the rule combination with the largest saving: the discount on items and
 * shipping, plus the stated value of gifts. Every combination is applied in priority order.
 *
 * It compares every combination if there are few enough. With more, it improves the
 * likeliest ones step by step, so it can miss the very best. `isExhaustive` tells which.
 *
 * There is no plan when nothing beats the priority outcome, so ties keep that outcome.
 */
function findBestDeal(
  rules: readonly PromoRule[],
  cartLines: readonly WorkingLineItem[],
  shippingCost: Decimal,
  currency: CurrencyCode,
): { plan?: BestDealPlan; isExhaustive: boolean } {
  const untouched = noRulesApplied(cartLines, shippingCost, {
    allocations: false,
    unitValues: rules.some(({ effect }) => UNIT_VALUE_EFFECTS.includes(effect.type)),
  });
  const toOutcome = (applied: AppliedRules) => ({
    ...applied,
    saving: rules
      .filter((rule) => applied.appliedRuleIds.includes(rule.id))
      .reduce((sum, rule) => sum.plus(giftValue(rule)), applied.totalDiscount),
  });

  // A rule that gives nothing on the untouched cart never will, so it is no choice to make.
  // A gift without a value is one, because it can still block a rule that saves money.
  const alone = new Map(rules.map((rule) => [rule, toOutcome(applyRules([rule], untouched, currency))]));
  const useful = rules.filter((rule) => alone.get(rule)!.appliedRuleIds.length > 0);
  if (!useful.some((a, i) => useful.slice(i + 1).some((b) => competes(a, b, cartLines)))) {
    return { isExhaustive: true };
  }

  // Each slot contributes at most one rule to a combination. Skipping a slot can only
  // help when it frees units for another BOGO or bundle, so only those slots offer null.
  const stackable = useful.filter((rule) => rule.stackable);
  const slots: Slot[] = [];
  const seenGroups = new Set<string>();
  for (const rule of stackable) {
    const group = rule.exclusivityGroup;
    if (group !== undefined && seenGroups.has(group)) {
      continue;
    }
    if (group !== undefined) {
      seenGroups.add(group);
    }
    const members = group === undefined ? [rule] : stackable.filter((other) => sharesGroup(rule, other));
    const sharesUnits = members.some((member) =>
      stackable.some((other) => !members.includes(other) && sharesOfferSku(member, other, cartLines)),
    );
    slots.push(sharesUnits ? [...members, null] : members);
  }

  const priority = toOutcome(applyRules(rules, untouched, currency));
  let best: { chosen: readonly PromoRule[]; appliedRuleIds: readonly string[]; saving: Decimal } | undefined;
  const consider = (chosen: readonly PromoRule[], { appliedRuleIds, saving }: ReturnType<typeof toOutcome>) => {
    if (saving.gt(best?.saving ?? priority.saving)) {
      best = { chosen, appliedRuleIds, saving };
    }
  };

  // Combinations that start with the same rules share the work for those rules
  const prefixes = new Map<string, AppliedRules>([['', untouched]]);
  const applyShared = (chosen: readonly PromoRule[]): AppliedRules => {
    let applied = untouched;
    let key = '';
    chosen.forEach((rule, i) => {
      key += `${useful.indexOf(rule)},`;
      const known = prefixes.get(key);
      applied = known ?? applyRules([rule], applied, currency);
      if (known === undefined && i < chosen.length - 1) {
        prefixes.set(key, applied);
      }
    });
    return applied;
  };
  const tryChoice = (choice: Slot): Decimal => {
    const chosen = useful.filter((rule) => choice.includes(rule));
    const outcome = toOutcome(applyShared(chosen));
    consider(chosen, outcome);
    return outcome.saving;
  };

  const maxTries = maxCombinationTries(cartLines.length);
  const isExhaustive =
    slots.reduce((count, slot) => count * slot.length, 1) <= Math.max(ALWAYS_COMPARED_COMBINATIONS, maxTries);
  if (isExhaustive) {
    let choices: Slot[] = [[]];
    for (const slot of slots) {
      choices = choices.flatMap((choice) => slot.map((rule) => [...choice, rule]));
    }
    choices.forEach(tryChoice);
  } else {
    // The rules that save the most alone come first, both within a slot and between slots
    const savingAlone = (rule: PromoRule | null) => (rule === null ? ZERO : alone.get(rule)!.saving);
    const ranked = slots
      .map((slot): Slot => [...slot].sort((a, b) => savingAlone(b).cmp(savingAlone(a))))
      .sort((a, b) => savingAlone(b[0]!).cmp(savingAlone(a[0]!)));
    // Slots that can stay empty do so at first, which leaves the units to the rule under test
    const emptiest = ranked.map((slot) => (slot.includes(null) ? null : slot[0]!));
    const seeds = ranked
      .flatMap((slot, i) => (slot.includes(null) ? slot.map((rule) => ({ rule, i })) : []))
      .filter(({ rule }) => rule !== null)
      .sort((a, b) => savingAlone(b.rule).cmp(savingAlone(a.rule)));
    const startWith = (...chosen: typeof seeds): Slot =>
      emptiest.map((other, i) => chosen.find((seed) => seed.i === i)?.rule ?? other);
    const starts = function* (): Generator<Slot> {
      yield ranked.map(
        (slot, i) => slot.find((rule) => rule !== null && priority.appliedRuleIds.includes(rule.id)) ?? emptiest[i]!,
      );
      yield* seeds.map((seed) => startWith(seed));
      // Two offers can be worth more together than any one that they keep out
      for (const [i, second] of seeds.entries()) {
        yield* seeds.slice(0, i).filter((first) => first.i !== second.i).map((first) => startWith(first, second));
      }
    };
    improveChoices(ranked, starts(), tryChoice, maxTries);
  }
  for (const rule of useful.filter(({ stackable: stacks }) => !stacks)) {
    consider([rule], alone.get(rule)!);
  }
  if (best === undefined) {
    return { isExhaustive };
  }

  const { chosen, appliedRuleIds, saving } = best;
  return {
    isExhaustive,
    plan: {
      // Rules that give nothing stay in, so they are rejected for their own reason
      allowedRuleIds: new Set(
        rules.filter((rule) => chosen.includes(rule) || !useful.includes(rule)).map((rule) => rule.id),
      ),
      appliedRuleIds,
      saving,
      prioritySaving: priority.saving,
    },
  };
}

/**
 * Changes one slot at a time for as long as that saves more, from each starting choice in
 * turn. It tries at most `maxTries` choices, always in the same order.
 */
function improveChoices(
  slots: readonly Slot[],
  starts: Iterable<Slot>,
  tryChoice: (choice: Slot) => Decimal,
  maxTries: number,
): void {
  const tried = new Map<string, Decimal>();
  /** Undefined means that there are no tries left. */
  const getSaving = (choice: Slot): Decimal | undefined => {
    const key = choice.map((rule, i) => slots[i]!.indexOf(rule)).join();
    let saving = tried.get(key);
    if (saving === undefined && tried.size < maxTries) {
      saving = tryChoice(choice);
      tried.set(key, saving);
    }
    return saving;
  };

  for (const start of starts) {
    let current = start;
    let saving = getSaving(current);
    let unchanged = 0;
    for (let i = 0; unchanged < slots.length; i = (i + 1) % slots.length) {
      const before = current;
      for (const rule of slots[i]!) {
        const next = before.map((other, j) => (j === i ? rule : other));
        const nextSaving = getSaving(next);
        if (saving === undefined || nextSaving === undefined) {
          return;
        }
        if (nextSaving.gt(saving)) {
          current = next;
          saving = nextSaving;
        }
      }
      unchanged = current === before ? unchanged + 1 : 0;
    }
  }
}

/**
 * Deterministic, stateless, zero-I/O promotional stacking evaluation engine.
 *
 * 5-stage pipeline:
 *   1. MARKET_FILTER    — market, schedule (asOf), coupon code, customer, currency, and minSubtotal eligibility
 *   2. PRIORITY_SORT    — deterministic priority ascending, then rule.id ascending
 *   3. MUTUAL_EXCLUSION — exclusivityGroup and non-stackable conflict resolution
 *   4. PRORATION_APPLY  — Largest Remainder penny-exact proration & effect application
 *   5. ZERO_FLOOR_CLAMP — clamp line/shipping totals >= 0.00 & emit final audit summary
 *
 * Stages 3 and 4 run together, one rule at a time, so that only a rule that
 * actually gave a discount or gift can exclude a later one.
 *
 * With `selection: 'BEST_DEAL'`, the rule combination that saves the most is
 * chosen before stage 3, and only its rules are admitted.
 */
export function calculate(input: PromoEvaluationInput): PromoEvaluationResult {
  const {
    asOfMs,
    shippingCost,
    normalizedItems,
    workingLines: cartLines,
    canonicalRules,
  } = validateAndNormalizeInput(input);

  const codes = normalizeCodes(input.codes);
  const customer = normalizeCustomer(input.customer);

  const evaluationId = computeEvaluationId(
    input.market,
    input.currency,
    input.asOf,
    toMoney(shippingCost, input.currency),
    normalizedItems,
    codes,
    customer,
    input.selection ?? 'PRIORITY',
    canonicalRules,
  );

  const originalSubtotal = cartLines.reduce(
    (sum, line) => sum.plus(line.originalSubtotal),
    ZERO,
  );

  const rejectedPromos: RejectedPromo[] = [];
  const auditTrail: AuditEntry[] = [];

  // -------------------------------------------------------------------------
  // Stage 1: MARKET_FILTER (market, active window, coupon code, customer, currency, minSubtotal)
  // -------------------------------------------------------------------------
  const eligibleAfterFilter: PromoRule[] = [];

  for (const rule of canonicalRules) {
    if (rule.markets !== undefined && rule.markets.length > 0 && !rule.markets.includes(input.market)) {
      const detail = `Rule "${rule.id}" is restricted to markets [${rule.markets.join(', ')}], not "${input.market}"`;
      rejectedPromos.push({ ruleId: rule.id, reason: 'MARKET_MISMATCH', detail });
      auditTrail.push({ stage: 'MARKET_FILTER', ruleId: rule.id, action: 'REJECT', detail });
      continue;
    }

    const startsMs = rule.startsAt !== undefined ? Date.parse(rule.startsAt) : Number.NEGATIVE_INFINITY;
    const endsMs = rule.endsAt !== undefined ? Date.parse(rule.endsAt) : Number.POSITIVE_INFINITY;
    if (asOfMs < startsMs || asOfMs > endsMs) {
      const detail = `Rule "${rule.id}" is not active at ${input.asOf}`;
      rejectedPromos.push({ ruleId: rule.id, reason: 'NOT_ACTIVE', detail });
      auditTrail.push({ stage: 'MARKET_FILTER', ruleId: rule.id, action: 'REJECT', detail });
      continue;
    }

    if (rule.code !== undefined && !codes.includes(normalizeCode(rule.code))) {
      const detail = `Rule "${rule.id}" requires a coupon code that was not provided`;
      rejectedPromos.push({ ruleId: rule.id, reason: 'CODE_NOT_PROVIDED', detail });
      auditTrail.push({ stage: 'MARKET_FILTER', ruleId: rule.id, action: 'REJECT', detail });
      continue;
    }

    const unmetCondition =
      rule.customerConditions !== undefined
        ? getUnmetCustomerCondition(rule.customerConditions, customer)
        : null;
    if (unmetCondition !== null) {
      const detail = `Rule "${rule.id}" is only for ${unmetCondition}`;
      rejectedPromos.push({ ruleId: rule.id, reason: 'CUSTOMER_NOT_ELIGIBLE', detail });
      auditTrail.push({ stage: 'MARKET_FILTER', ruleId: rule.id, action: 'REJECT', detail });
      continue;
    }

    const currencyMismatch = getRuleCurrencyMismatch(rule, input.currency);
    if (currencyMismatch !== null) {
      rejectedPromos.push({
        ruleId: rule.id,
        reason: 'CURRENCY_MISMATCH',
        detail: currencyMismatch,
      });
      auditTrail.push({
        stage: 'MARKET_FILTER',
        ruleId: rule.id,
        action: 'REJECT',
        detail: currencyMismatch,
      });
      continue;
    }

    if (rule.minSubtotal !== undefined) {
      const minRequired = new Decimal(rule.minSubtotal.amount);
      if (originalSubtotal.lt(minRequired)) {
        const detail = `Cart subtotal ${originalSubtotal.toFixed(2)} is below minSubtotal ${minRequired.toFixed(2)}`;
        rejectedPromos.push({ ruleId: rule.id, reason: 'MIN_SUBTOTAL_NOT_MET', detail });
        auditTrail.push({ stage: 'MARKET_FILTER', ruleId: rule.id, action: 'REJECT', detail });
        continue;
      }
    }

    eligibleAfterFilter.push(rule);
    auditTrail.push({
      stage: 'MARKET_FILTER',
      ruleId: rule.id,
      action: 'PASS',
      detail: `Rule "${rule.id}" passed market, schedule, coupon code, customer, currency, and subtotal checks`,
    });
  }

  // -------------------------------------------------------------------------
  // Stage 2: PRIORITY_SORT (priority ascending, tie-break by id ascending)
  // -------------------------------------------------------------------------
  const sortedEligible = [...eligibleAfterFilter].sort(comparePriority);

  auditTrail.push({
    stage: 'PRIORITY_SORT',
    action: 'ORDER',
    detail:
      sortedEligible.length > 0
        ? `Evaluation order: ${sortedEligible.map((r) => `${r.id}(p=${r.priority})`).join(' -> ')}`
        : 'No eligible rules to sort',
  });

  const { plan, isExhaustive } =
    input.selection === 'BEST_DEAL'
      ? findBestDeal(sortedEligible, cartLines, shippingCost, input.currency)
      : { plan: undefined, isExhaustive: true };
  if (!isExhaustive) {
    auditTrail.push({
      stage: 'MUTUAL_EXCLUSION',
      action: 'LIMIT',
      detail: 'Too many rule combinations compete for this cart, so only the likeliest were compared',
    });
  }
  if (plan !== undefined) {
    const giftNote = sortedEligible.some((rule) => giftValue(rule).gt(ZERO))
      ? ', counting gifts at their stated value'
      : '';
    auditTrail.push({
      stage: 'MUTUAL_EXCLUSION',
      action: 'SELECT',
      detail: `Best deal: [${plan.appliedRuleIds.join(', ')}] saves ${plan.saving.toFixed(2)} ${input.currency}, priority order would save ${plan.prioritySaving.toFixed(2)} ${input.currency}${giftNote}`,
    });
  }

  const applied = applyRules(sortedEligible, noRulesApplied(cartLines, shippingCost), input.currency, plan);
  const { workingLines, appliedRuleIds, remainingShipping, ruleDiscounts, earnedGifts } = applied;
  rejectedPromos.push(...applied.rejectedPromos);
  auditTrail.push(...applied.auditTrail);

  // -------------------------------------------------------------------------
  // Stage 5: ZERO_FLOOR_CLAMP & final totals
  // -------------------------------------------------------------------------
  const lineItems: LineItemAdjustment[] = workingLines.map((line) => {
    const clampedFinal = Decimal.max(ZERO, line.remainingSubtotal);
    const effectiveDiscount = line.originalSubtotal.minus(clampedFinal);
    return {
      lineId: line.lineId,
      sku: line.sku,
      quantity: line.quantity,
      originalSubtotal: toMoney(line.originalSubtotal, input.currency),
      totalDiscount: toMoney(effectiveDiscount, input.currency),
      finalSubtotal: toMoney(clampedFinal, input.currency),
      appliedRuleIds: [...line.appliedRuleIds],
    };
  });

  const finalSubtotal = workingLines.reduce(
    (sum, line) => sum.plus(Decimal.max(ZERO, line.remainingSubtotal)),
    ZERO,
  );
  const totalItemDiscount = originalSubtotal.minus(finalSubtotal);
  const finalShipping = Decimal.max(ZERO, remainingShipping);
  const effectiveShippingDiscount = shippingCost.minus(finalShipping);
  const totalDiscount = totalItemDiscount.plus(effectiveShippingDiscount);
  const grandTotal = Decimal.max(ZERO, finalSubtotal.plus(finalShipping));

  auditTrail.push({
    stage: 'ZERO_FLOOR_CLAMP',
    action: 'FINALIZE',
    detail: `Finalized grandTotal=${grandTotal.toFixed(2)} ${input.currency} (itemDiscount=${totalItemDiscount.toFixed(2)}, shippingDiscount=${effectiveShippingDiscount.toFixed(2)})`,
    discountAmount: toMoney(totalDiscount, input.currency),
  });

  return {
    evaluationId,
    market: input.market,
    currency: input.currency,
    asOf: input.asOf,
    originalSubtotal: toMoney(originalSubtotal, input.currency),
    totalItemDiscount: toMoney(totalItemDiscount, input.currency),
    shippingCost: toMoney(shippingCost, input.currency),
    shippingDiscount: toMoney(effectiveShippingDiscount, input.currency),
    totalDiscount: toMoney(totalDiscount, input.currency),
    finalSubtotal: toMoney(finalSubtotal, input.currency),
    finalShipping: toMoney(finalShipping, input.currency),
    grandTotal: toMoney(grandTotal, input.currency),
    lineItems,
    ruleDiscounts,
    earnedGifts,
    appliedRuleIds,
    rejectedPromos,
    auditTrail,
  };
}

function giftQuantity(gifts: readonly EarnedGift[], sku: string): number {
  return gifts.filter((gift) => gift.sku === sku).reduce((sum, gift) => sum + gift.quantity, 0);
}

/** Compares gifts by SKU, whichever rules earned them. */
function compareGifts(legacy: readonly EarnedGift[], candidate: readonly EarnedGift[]): GiftDelta[] {
  const skus = [...new Set([...legacy, ...candidate].map(({ sku }) => sku))].sort(compareAscii);
  return skus
    .map((sku) => ({
      sku,
      legacyQuantity: giftQuantity(legacy, sku),
      candidateQuantity: giftQuantity(candidate, sku),
    }))
    .filter(({ legacyQuantity, candidateQuantity }) => legacyQuantity !== candidateQuantity);
}

/**
 * Shadow-validation diff comparing a legacy rule set against a candidate rule set
 * on the exact same cart/market/timestamp snapshot.
 */
export function diff(
  baseInput: Omit<PromoEvaluationInput, 'rules'>,
  legacyRules: readonly PromoRule[],
  candidateRules: readonly PromoRule[],
): PromoDiffResult {
  const legacyResult = calculate({ ...baseInput, rules: legacyRules });
  const candidateResult = calculate({ ...baseInput, rules: candidateRules });

  const grandTotalDelta = new Decimal(candidateResult.grandTotal.amount).minus(
    new Decimal(legacyResult.grandTotal.amount),
  );
  const totalDiscountDelta = new Decimal(candidateResult.totalDiscount.amount).minus(
    new Decimal(legacyResult.totalDiscount.amount),
  );

  const legacyAppliedSet = new Set(legacyResult.appliedRuleIds);
  const candidateAppliedSet = new Set(candidateResult.appliedRuleIds);

  const addedRuleIds = candidateResult.appliedRuleIds.filter((id) => !legacyAppliedSet.has(id));
  const removedRuleIds = legacyResult.appliedRuleIds.filter((id) => !candidateAppliedSet.has(id));

  const candidateLineMap = new Map(candidateResult.lineItems.map((l) => [l.lineId, l]));
  const lineItemDeltas: LineItemDiffDelta[] = legacyResult.lineItems.map((legacyLine) => {
    const candidateLine = candidateLineMap.get(legacyLine.lineId)!;
    const delta = new Decimal(candidateLine.finalSubtotal.amount).minus(
      new Decimal(legacyLine.finalSubtotal.amount),
    );
    return {
      lineId: legacyLine.lineId,
      sku: legacyLine.sku,
      legacyFinalSubtotal: legacyLine.finalSubtotal,
      candidateFinalSubtotal: candidateLine.finalSubtotal,
      delta: toMoney(delta, baseInput.currency),
    };
  });

  const giftDeltas = compareGifts(legacyResult.earnedGifts, candidateResult.earnedGifts);

  const isMatch =
    grandTotalDelta.isZero() &&
    totalDiscountDelta.isZero() &&
    addedRuleIds.length === 0 &&
    removedRuleIds.length === 0 &&
    giftDeltas.length === 0 &&
    lineItemDeltas.every((entry) => new Decimal(entry.delta.amount).isZero());

  return {
    legacyEvaluationId: legacyResult.evaluationId,
    candidateEvaluationId: candidateResult.evaluationId,
    isMatch,
    grandTotalDelta: toMoney(grandTotalDelta, baseInput.currency),
    totalDiscountDelta: toMoney(totalDiscountDelta, baseInput.currency),
    addedRuleIds,
    removedRuleIds,
    lineItemDeltas,
    giftDeltas,
    legacyResult,
    candidateResult,
  };
}
