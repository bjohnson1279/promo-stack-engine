import { z } from 'zod';
import { CURRENCY_CODES } from '../domain/types.js';

const NON_NEGATIVE_DECIMAL_REGEX = /^\d+(\.\d{1,4})?$/;
const SIGNED_DECIMAL_REGEX = /^-?\d+(\.\d{1,4})?$/;

export const CurrencyCodeSchema = z.enum(CURRENCY_CODES);

export const MoneySchema = z.object({
  amount: z
    .string()
    .regex(NON_NEGATIVE_DECIMAL_REGEX, 'Must be a non-negative decimal string (e.g. "19.99")'),
  currency: CurrencyCodeSchema,
});

export const SignedMoneySchema = z.object({
  amount: z
    .string()
    .regex(SIGNED_DECIMAL_REGEX, 'Must be a signed decimal string (e.g. "-5.00" or "5.00")'),
  currency: CurrencyCodeSchema,
});

export const CartItemSchema = z.object({
  lineId: z.string().min(1).optional(),
  sku: z.string().min(1),
  quantity: z.number().int().positive(),
  unitPrice: MoneySchema,
  category: z.string().min(1).optional(),
  tags: z.array(z.string().min(1)).optional(),
});

const PercentSchema = z
  .string()
  .regex(NON_NEGATIVE_DECIMAL_REGEX, 'Must be a non-negative percentage string');

// Tiers and bundle items are strict, so a misspelled or conflicting field is an error instead of being ignored
export const SpendTierSchema = z.strictObject({
  minSubtotal: MoneySchema,
  percent: PercentSchema,
});

export const QuantityTierSchema = z.union([
  z.strictObject({ minQuantity: z.number().int().positive(), percent: PercentSchema }),
  z.strictObject({ minQuantity: z.number().int().positive(), unitPrice: MoneySchema }),
]);

export const BundleItemSchema = z.strictObject({
  sku: z.string().min(1),
  quantity: z.number().int().positive(),
});

export const PromoEffectSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('PERCENT_OFF_ORDER'),
    percent: PercentSchema,
    maxDiscount: MoneySchema.optional(),
  }),
  z.object({
    type: z.literal('FIXED_OFF_ORDER'),
    amount: MoneySchema,
  }),
  z.object({
    type: z.literal('PERCENT_OFF_SKU'),
    targetSkus: z.array(z.string().min(1)).min(1),
    percent: PercentSchema,
    maxDiscount: MoneySchema.optional(),
  }),
  z.object({
    type: z.literal('FIXED_OFF_SKU'),
    targetSkus: z.array(z.string().min(1)).min(1),
    amount: MoneySchema,
    maxDiscount: MoneySchema.optional(),
  }),
  z.object({
    type: z.literal('BUNDLE'),
    items: z.array(BundleItemSchema).min(1),
    price: MoneySchema,
  }),
  // Strict, so a misspelled maxPerOrder is an error instead of an uncapped offer
  z.strictObject({
    type: z.literal('BUNDLE_ANY'),
    quantity: z.number().int().positive(),
    price: MoneySchema,
    maxPerOrder: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal('BOGO'),
    buySku: z.string().min(1),
    buyQuantity: z.number().int().positive(),
    getSku: z.string().min(1),
    getQuantity: z.number().int().positive(),
    discountPercent: PercentSchema.optional(),
    maxPerOrder: z.number().int().positive().optional(),
  }),
  // Strict, so a misspelled maxPerOrder is an error instead of an uncapped offer
  z.strictObject({
    type: z.literal('BOGO_ANY'),
    buyQuantity: z.number().int().positive(),
    getQuantity: z.number().int().positive(),
    discountPercent: PercentSchema.optional(),
    maxPerOrder: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal('TIERED_SPEND'),
    tiers: z.array(SpendTierSchema).min(1),
  }),
  z.object({
    type: z.literal('TIERED_QUANTITY'),
    tiers: z.array(QuantityTierSchema).min(1),
  }),
  z.object({
    type: z.literal('FREE_SHIPPING'),
  }),
  // Strict, so a misspelled maxDiscount is an error instead of an uncapped discount
  z.strictObject({
    type: z.literal('FIXED_OFF_SHIPPING'),
    amount: MoneySchema,
  }),
  z.strictObject({
    type: z.literal('PERCENT_OFF_SHIPPING'),
    percent: PercentSchema,
    maxDiscount: MoneySchema.optional(),
  }),
  // Strict, so a misspelled value is an error instead of a gift that BEST_DEAL counts as worthless
  z.strictObject({
    type: z.literal('FREE_GIFT'),
    sku: z.string().min(1),
    quantity: z.number().int().positive(),
    value: MoneySchema.optional(),
  }),
]);

// Strict, so a misspelled field is an error instead of silently changing which items match
export const ItemSelectorSchema = z
  .strictObject({
    skus: z.array(z.string().min(1)).optional(),
    categories: z.array(z.string().min(1)).optional(),
    tags: z.array(z.string().min(1)).optional(),
  })
  .refine(
    ({ skus, categories, tags }) => [skus, categories, tags].some((list) => list?.length),
    'Must list at least one SKU, category, or tag',
  );

// Strict, so a misspelled detail is an error, and personal data the engine has no use for is refused
export const CustomerDetailsSchema = z.strictObject({
  isFirstOrder: z.boolean().optional(),
  segments: z.array(z.string().min(1)).optional(),
  loyaltyTier: z.string().min(1).optional(),
});

// Strict, so a misspelled condition is an error instead of opening the rule to everyone
export const CustomerConditionsSchema = z
  .strictObject({
    firstOrderOnly: z.literal(true).optional(),
    segments: z.array(z.string().min(1)).min(1).optional(),
    loyaltyTiers: z.array(z.string().min(1)).min(1).optional(),
  })
  .refine(
    (conditions) => Object.values(conditions).some((condition) => condition !== undefined),
    'Must set at least one customer condition',
  );

export const PromoRuleSchema = z.object({
  id: z.string().min(1),
  code: z.string().min(1).optional(),
  name: z.string().min(1),
  priority: z.number().int(),
  markets: z.array(z.string().min(1)).optional(),
  startsAt: z.string().datetime({ offset: true }).optional(),
  endsAt: z.string().datetime({ offset: true }).optional(),
  minSubtotal: MoneySchema.optional(),
  customerConditions: CustomerConditionsSchema.optional(),
  exclusivityGroup: z.string().min(1).optional(),
  stackable: z.boolean(),
  appliesTo: ItemSelectorSchema.optional(),
  excludes: ItemSelectorSchema.optional(),
  effect: PromoEffectSchema,
});

export const PromoSelectionSchema = z.enum(['PRIORITY', 'BEST_DEAL']);

export const PromoEvaluationInputSchema = z.object({
  market: z.string().min(1),
  currency: CurrencyCodeSchema,
  asOf: z.string().datetime({ offset: true }),
  items: z.array(CartItemSchema),
  shippingCost: MoneySchema,
  codes: z.array(z.string().min(1)).optional(),
  customer: CustomerDetailsSchema.optional(),
  selection: PromoSelectionSchema.optional(),
  rules: z.array(PromoRuleSchema),
});

export const PromoDiffInputSchema = z.object({
  market: z.string().min(1),
  currency: CurrencyCodeSchema,
  asOf: z.string().datetime({ offset: true }),
  items: z.array(CartItemSchema),
  shippingCost: MoneySchema,
  codes: z.array(z.string().min(1)).optional(),
  customer: CustomerDetailsSchema.optional(),
  selection: PromoSelectionSchema.optional(),
  legacyRules: z.array(PromoRuleSchema),
  candidateRules: z.array(PromoRuleSchema),
});

const MAX_CHECKED_RULES = 1000;

/** The currency that carts in each market use, such as { "US": "USD" }. */
export const MarketCurrenciesSchema = z.record(z.string().min(1), CurrencyCodeSchema);

// Strict, so a misspelled option is an error instead of a check that silently does not run
export const RuleCheckInputSchema = z.strictObject({
  rules: z.array(PromoRuleSchema).max(MAX_CHECKED_RULES),
  marketCurrencies: MarketCurrenciesSchema.optional(),
  asOf: z.string().datetime({ offset: true }).optional(),
  limitedRuleIds: z.array(z.string().min(1)).optional(),
});

export const RuleFindingSchema = z.object({
  code: z.enum(['INVERTED_SCHEDULE', 'DUPLICATE_CODE', 'SHADOWED_RULE', 'CURRENCY_MISMATCH']),
  severity: z.enum(['ERROR', 'WARNING']),
  ruleId: z.string(),
  relatedRuleIds: z.array(z.string()).readonly(),
  message: z.string(),
});

export const RuleCheckResultSchema = z.object({
  findings: z.array(RuleFindingSchema).readonly(),
});

export const RejectionReasonSchema = z.enum([
  'MARKET_MISMATCH',
  'NOT_ACTIVE',
  'CODE_NOT_PROVIDED',
  'CUSTOMER_NOT_ELIGIBLE',
  'MIN_SUBTOTAL_NOT_MET',
  'CURRENCY_MISMATCH',
  'EXCLUSIVITY_CONFLICT',
  'NO_ELIGIBLE_ITEMS',
  'TIER_NOT_REACHED',
  'ZERO_DISCOUNT',
]);

export const RejectedPromoSchema = z.object({
  ruleId: z.string(),
  reason: RejectionReasonSchema,
  detail: z.string(),
  conflictingRuleId: z.string().optional(),
});

export const AuditStageSchema = z.enum([
  'MARKET_FILTER',
  'PRIORITY_SORT',
  'MUTUAL_EXCLUSION',
  'PRORATION_APPLY',
  'ZERO_FLOOR_CLAMP',
]);

export const AuditEntrySchema = z.object({
  stage: AuditStageSchema,
  ruleId: z.string().optional(),
  action: z.string(),
  detail: z.string(),
  discountAmount: MoneySchema.optional(),
  skuAllocations: z.record(z.string(), MoneySchema).optional(),
});

export const LineItemAdjustmentSchema = z.object({
  lineId: z.string(),
  sku: z.string(),
  quantity: z.number().int().positive(),
  originalSubtotal: MoneySchema,
  totalDiscount: MoneySchema,
  finalSubtotal: MoneySchema,
  appliedRuleIds: z.array(z.string()).readonly(),
});

export const EarnedGiftSchema = z.object({
  ruleId: z.string(),
  sku: z.string(),
  quantity: z.number().int().positive(),
});

export const RuleDiscountSchema = z.object({
  ruleId: z.string(),
  discount: MoneySchema,
  giftValue: MoneySchema.optional(),
});

export const PromoEvaluationResultSchema = z.object({
  evaluationId: z.string(),
  market: z.string(),
  currency: CurrencyCodeSchema,
  asOf: z.string(),
  originalSubtotal: MoneySchema,
  totalItemDiscount: MoneySchema,
  shippingCost: MoneySchema,
  shippingDiscount: MoneySchema,
  totalDiscount: MoneySchema,
  finalSubtotal: MoneySchema,
  finalShipping: MoneySchema,
  grandTotal: MoneySchema,
  lineItems: z.array(LineItemAdjustmentSchema).readonly(),
  ruleDiscounts: z.array(RuleDiscountSchema).readonly(),
  earnedGifts: z.array(EarnedGiftSchema).readonly(),
  appliedRuleIds: z.array(z.string()).readonly(),
  rejectedPromos: z.array(RejectedPromoSchema).readonly(),
  auditTrail: z.array(AuditEntrySchema).readonly(),
});

export const LineItemDiffDeltaSchema = z.object({
  lineId: z.string(),
  sku: z.string(),
  legacyFinalSubtotal: MoneySchema,
  candidateFinalSubtotal: MoneySchema,
  delta: SignedMoneySchema,
});

export const GiftDeltaSchema = z.object({
  sku: z.string(),
  legacyQuantity: z.number().int().nonnegative(),
  candidateQuantity: z.number().int().nonnegative(),
});

export const PromoDiffResultSchema = z.object({
  legacyEvaluationId: z.string(),
  candidateEvaluationId: z.string(),
  isMatch: z.boolean(),
  grandTotalDelta: SignedMoneySchema,
  totalDiscountDelta: SignedMoneySchema,
  addedRuleIds: z.array(z.string()).readonly(),
  removedRuleIds: z.array(z.string()).readonly(),
  lineItemDeltas: z.array(LineItemDiffDeltaSchema).readonly(),
  giftDeltas: z.array(GiftDeltaSchema).readonly(),
  legacyResult: PromoEvaluationResultSchema,
  candidateResult: PromoEvaluationResultSchema,
});

export const HealthResponseSchema = z.object({
  status: z.literal('ok'),
  service: z.literal('promo-stack-engine'),
  version: z.string(),
});

export const ProblemFieldErrorSchema = z.object({
  field: z.string(),
  message: z.string(),
  code: z.string().optional(),
});

export const ProblemDetailsSchema = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number().int(),
  detail: z.string(),
  instance: z.string(),
  errors: z.array(ProblemFieldErrorSchema).optional(),
});
