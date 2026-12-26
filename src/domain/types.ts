export const CURRENCY_CODES = ['USD', 'EUR', 'GBP', 'CAD', 'AUD'] as const;
export type CurrencyCode = (typeof CURRENCY_CODES)[number];

export interface Money {
  readonly amount: string;
  readonly currency: CurrencyCode;
}

export interface CartItem {
  /** Tells apart lines with the same SKU, so it must be unique in the cart. Defaults to the SKU. */
  readonly lineId?: string;
  readonly sku: string;
  readonly quantity: number;
  readonly unitPrice: Money;
  readonly category?: string;
  readonly tags?: readonly string[];
}

export interface SpendTier {
  readonly minSubtotal: Money;
  readonly percent: string;
}

/** Sets either a percentage off or a new unit price. */
export type QuantityTier =
  | { readonly minQuantity: number; readonly percent: string; readonly unitPrice?: never }
  | { readonly minQuantity: number; readonly unitPrice: Money; readonly percent?: never };

/** How many units of one SKU go into each bundle. */
export interface BundleItem {
  readonly sku: string;
  readonly quantity: number;
}

export type PromoEffect =
  | {
      readonly type: 'PERCENT_OFF_ORDER';
      readonly percent: string;
      readonly maxDiscount?: Money;
    }
  | {
      readonly type: 'FIXED_OFF_ORDER';
      readonly amount: Money;
    }
  | {
      readonly type: 'PERCENT_OFF_SKU';
      readonly targetSkus: readonly string[];
      readonly percent: string;
      readonly maxDiscount?: Money;
    }
  | {
      /** Takes the amount off every unit of the target SKUs, down to zero. */
      readonly type: 'FIXED_OFF_SKU';
      readonly targetSkus: readonly string[];
      readonly amount: Money;
      /** Caps the whole discount, across all units and SKUs. */
      readonly maxDiscount?: Money;
    }
  | {
      /** Sells each complete set of the listed items for one price. */
      readonly type: 'BUNDLE';
      readonly items: readonly BundleItem[];
      readonly price: Money;
    }
  | {
      /**
       * Sells any N of the rule's items for one price. Units of different SKUs count
       * together, and the units with the highest list prices go in first. Set appliesTo
       * on the rule to limit it to a category.
       */
      readonly type: 'BUNDLE_ANY';
      /** How many units make one bundle. */
      readonly quantity: number;
      readonly price: Money;
      /** How many bundles one cart can have. Omitted means no limit. */
      readonly maxPerOrder?: number;
    }
  | {
      readonly type: 'BOGO';
      readonly buySku: string;
      readonly buyQuantity: number;
      readonly getSku: string;
      readonly getQuantity: number;
      /** Defaults to 100, which is free. */
      readonly discountPercent?: string;
      /** How many times the offer applies in one cart. Omitted means no limit. */
      readonly maxPerOrder?: number;
    }
  | {
      /**
       * Buy any N of the rule's items, get M more discounted. Units of different SKUs
       * count together, and the units with the lowest list prices get the discount.
       * Set appliesTo on the rule to limit it to a category.
       */
      readonly type: 'BOGO_ANY';
      readonly buyQuantity: number;
      readonly getQuantity: number;
      /** Defaults to 100, which is free. */
      readonly discountPercent?: string;
      /** How many times the offer applies in one cart. Omitted means no limit. */
      readonly maxPerOrder?: number;
    }
  | {
      /** The highest tier reached by the rule's items, at their original prices, applies to all of them. */
      readonly type: 'TIERED_SPEND';
      /** In ascending threshold order. */
      readonly tiers: readonly SpendTier[];
    }
  | {
      /** Each SKU is counted on its own, over all its lines, and the highest tier it reaches applies to all its units. */
      readonly type: 'TIERED_QUANTITY';
      /** In ascending threshold order. */
      readonly tiers: readonly QuantityTier[];
    }
  | {
      readonly type: 'FREE_SHIPPING';
    }
  | {
      /** Takes the amount off the shipping left to pay, down to zero. */
      readonly type: 'FIXED_OFF_SHIPPING';
      readonly amount: Money;
    }
  | {
      /** Takes the percentage off the shipping left to pay. */
      readonly type: 'PERCENT_OFF_SHIPPING';
      readonly percent: string;
      readonly maxDiscount?: Money;
    }
  | {
      /** Earns an item for the caller to add to the cart. It changes no totals. */
      readonly type: 'FREE_GIFT';
      readonly sku: string;
      readonly quantity: number;
      /** What one unit is worth. Only BEST_DEAL reads it, and omitted counts as 0.00. */
      readonly value?: Money;
    };

export type ExclusivityGroup = string;

/** Matches a cart item that has any of the listed SKUs, categories, or tags. Matching is exact. */
export interface ItemSelector {
  readonly skus?: readonly string[];
  readonly categories?: readonly string[];
  readonly tags?: readonly string[];
}

/** What the caller knows about the shopper. The engine looks nothing up, so a missing detail meets no condition. */
export interface CustomerDetails {
  /** Whether this cart would be the customer's first order. */
  readonly isFirstOrder?: boolean;
  readonly segments?: readonly string[];
  readonly loyaltyTier?: string;
}

/**
 * Who can use a rule. Every condition that is set must be met, and a list is met
 * by any one of its values. Matching is exact. At least one condition is required.
 */
export interface CustomerConditions {
  readonly firstOrderOnly?: true;
  readonly segments?: readonly string[];
  /** Tiers have no order here, so list every tier that qualifies. */
  readonly loyaltyTiers?: readonly string[];
}

export interface PromoRule {
  readonly id: string;
  /** When set, the rule applies only if the evaluation input includes this code. */
  readonly code?: string;
  readonly name: string;
  readonly priority: number;
  readonly markets?: readonly string[];
  readonly startsAt?: string;
  readonly endsAt?: string;
  readonly minSubtotal?: Money;
  /** Limits the rule to matching customers. Omitted means everyone. */
  readonly customerConditions?: CustomerConditions;
  readonly exclusivityGroup?: ExclusivityGroup;
  readonly stackable: boolean;
  /** Limits the rule to matching cart items. Omitted means every item. */
  readonly appliesTo?: ItemSelector;
  /** Keeps matching cart items out of the rule, even if appliesTo or the effect names them. */
  readonly excludes?: ItemSelector;
  readonly effect: PromoEffect;
}

export type RejectionReason =
  | 'MARKET_MISMATCH'
  | 'NOT_ACTIVE'
  | 'CODE_NOT_PROVIDED'
  | 'CUSTOMER_NOT_ELIGIBLE'
  | 'MIN_SUBTOTAL_NOT_MET'
  | 'CURRENCY_MISMATCH'
  | 'EXCLUSIVITY_CONFLICT'
  | 'NO_ELIGIBLE_ITEMS'
  | 'TIER_NOT_REACHED'
  | 'ZERO_DISCOUNT';

export interface RejectedPromo {
  readonly ruleId: string;
  readonly reason: RejectionReason;
  readonly detail: string;
  readonly conflictingRuleId?: string;
}

export type AuditStage =
  | 'MARKET_FILTER'
  | 'PRIORITY_SORT'
  | 'MUTUAL_EXCLUSION'
  | 'PRORATION_APPLY'
  | 'ZERO_FLOOR_CLAMP';

export interface AuditEntry {
  readonly stage: AuditStage;
  readonly ruleId?: string;
  readonly action: string;
  readonly detail: string;
  readonly discountAmount?: Money;
  /** A SKU on several lines has one entry, with the sum of its lines. */
  readonly skuAllocations?: Readonly<Record<string, Money>>;
}

export interface LineItemAdjustment {
  /** The cart line's `lineId`, or its SKU if it had none. */
  readonly lineId: string;
  readonly sku: string;
  readonly quantity: number;
  readonly originalSubtotal: Money;
  readonly totalDiscount: Money;
  readonly finalSubtotal: Money;
  readonly appliedRuleIds: readonly string[];
}

/** A free item for the caller to add to the cart. The engine does not check stock. */
export interface EarnedGift {
  readonly ruleId: string;
  readonly sku: string;
  readonly quantity: number;
}

/** What one applied rule gave the shopper. */
export interface RuleDiscount {
  readonly ruleId: string;
  /** Money off items and shipping. These add up to the result's totalDiscount. */
  readonly discount: Money;
  /** For a gift with a stated value: that value times the quantity. It is not part of any total. */
  readonly giftValue?: Money;
}

/**
 * How to choose between rules that cannot all apply together.
 * PRIORITY: the first in priority order wins. BEST_DEAL: the combination with
 * the largest total discount, plus the stated value of its gifts, wins, and ties fall back to PRIORITY.
 */
export type PromoSelection = 'PRIORITY' | 'BEST_DEAL';

export interface PromoEvaluationInput {
  readonly market: string;
  readonly currency: CurrencyCode;
  readonly asOf: string;
  readonly items: readonly CartItem[];
  readonly shippingCost: Money;
  /** Coupon codes the shopper entered. Matching ignores case and surrounding whitespace. */
  readonly codes?: readonly string[];
  readonly customer?: CustomerDetails;
  /** Defaults to PRIORITY. */
  readonly selection?: PromoSelection;
  readonly rules: readonly PromoRule[];
}

export interface PromoEvaluationResult {
  readonly evaluationId: string;
  readonly market: string;
  readonly currency: CurrencyCode;
  readonly asOf: string;
  readonly originalSubtotal: Money;
  readonly totalItemDiscount: Money;
  readonly shippingCost: Money;
  readonly shippingDiscount: Money;
  readonly totalDiscount: Money;
  readonly finalSubtotal: Money;
  readonly finalShipping: Money;
  readonly grandTotal: Money;
  readonly lineItems: readonly LineItemAdjustment[];
  /** One entry per applied rule, in the order the rules applied. */
  readonly ruleDiscounts: readonly RuleDiscount[];
  /** One entry per applied gift rule, in the order the rules applied. */
  readonly earnedGifts: readonly EarnedGift[];
  readonly appliedRuleIds: readonly string[];
  readonly rejectedPromos: readonly RejectedPromo[];
  readonly auditTrail: readonly AuditEntry[];
}

export interface LineItemDiffDelta {
  readonly lineId: string;
  readonly sku: string;
  readonly legacyFinalSubtotal: Money;
  readonly candidateFinalSubtotal: Money;
  readonly delta: Money;
}

/** A gift SKU whose earned quantity differs between the two rule sets. */
export interface GiftDelta {
  readonly sku: string;
  readonly legacyQuantity: number;
  readonly candidateQuantity: number;
}

export interface PromoDiffResult {
  readonly legacyEvaluationId: string;
  readonly candidateEvaluationId: string;
  readonly isMatch: boolean;
  readonly grandTotalDelta: Money;
  readonly totalDiscountDelta: Money;
  readonly addedRuleIds: readonly string[];
  readonly removedRuleIds: readonly string[];
  readonly lineItemDeltas: readonly LineItemDiffDelta[];
  /** Only the gifts that differ. */
  readonly giftDeltas: readonly GiftDelta[];
  readonly legacyResult: PromoEvaluationResult;
  readonly candidateResult: PromoEvaluationResult;
}

export interface RuleCheckInput {
  readonly rules: readonly PromoRule[];
  /** The currency that carts in each market use. A market that is not listed is not checked. */
  readonly marketCurrencies?: Readonly<Record<string, CurrencyCode>>;
  /** Rules that ended before this time are not compared with others. Omitted means none has. */
  readonly asOf?: string;
  /** Rules that can run out, such as those with a usage limit or budget. They never make another rule unreachable. */
  readonly limitedRuleIds?: readonly string[];
}

export type RuleFindingCode = 'INVERTED_SCHEDULE' | 'DUPLICATE_CODE' | 'SHADOWED_RULE' | 'CURRENCY_MISMATCH';

/** A likely mistake in a rule set. */
export interface RuleFinding {
  readonly code: RuleFindingCode;
  /** ERROR: the rule can never apply as written. WARNING: it may be intended. */
  readonly severity: 'ERROR' | 'WARNING';
  readonly ruleId: string;
  /** The rules with the same code, or the one in the way. */
  readonly relatedRuleIds: readonly string[];
  readonly message: string;
}

export class DomainValidationError extends Error {
  public readonly code: string;

  constructor(message: string, code = 'DOMAIN_VALIDATION_ERROR') {
    super(message);
    this.name = 'DomainValidationError';
    this.code = code;
  }
}
