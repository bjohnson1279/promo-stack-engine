export { calculate, diff } from './domain/engine.js';
export { checkRules } from './domain/rule-check.js';
export { prorateLargestRemainder, type ProrationTarget } from './domain/prorate.js';
export {
  DomainValidationError,
  type AuditEntry,
  type AuditStage,
  type BundleItem,
  type CartItem,
  type CurrencyCode,
  type CustomerConditions,
  type CustomerDetails,
  type EarnedGift,
  type ExclusivityGroup,
  type GiftDelta,
  type ItemSelector,
  type LineItemAdjustment,
  type LineItemDiffDelta,
  type Money,
  type PromoDiffResult,
  type PromoEffect,
  type PromoEvaluationInput,
  type PromoEvaluationResult,
  type PromoRule,
  type PromoSelection,
  type QuantityTier,
  type RejectedPromo,
  type RejectionReason,
  type RuleCheckInput,
  type RuleDiscount,
  type RuleFinding,
  type RuleFindingCode,
  type SpendTier,
} from './domain/types.js';
export {
  CustomerDetailsSchema,
  MarketCurrenciesSchema,
  PromoEvaluationInputSchema,
  PromoRuleSchema,
} from './api/schemas.js';
export { registerErrorHandlers } from './api/error-handler.js';
export { buildServer, type BuildServerOptions } from './api/server.js';
export {
  PROBLEM_CONTENT_TYPE,
  createProblemDetails,
  sendProblem,
  type ProblemDetails,
  type ProblemFieldError,
} from './api/problem.js';
