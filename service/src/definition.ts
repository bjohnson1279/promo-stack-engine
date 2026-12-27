import { checkRules, type CurrencyCode, type PromoRule } from 'promo-stack-engine';
import { MarketCurrenciesSchema, PromoRuleSchema } from 'promo-stack-engine/schemas';
import { z } from 'zod';
import { ServiceError } from './errors.js';

/** Used inside database keys and URLs, so the characters are limited. */
export const RuleIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,64}$/, 'Must be 1 to 64 letters, digits, dots, dashes, or underscores');

const CentsSchema = z.number().int().positive();

// Strict, so a misspelled limit is an error instead of an unlimited offer
export const LimitsSchema = z
  .strictObject({
    usesPerCustomer: z.number().int().positive().optional(),
    totalUses: z.number().int().positive().optional(),
    /** Whole cents per currency. A cart in any other currency does not get the rule. */
    budget: z
      .strictObject({
        USD: CentsSchema.optional(),
        EUR: CentsSchema.optional(),
        GBP: CentsSchema.optional(),
        CAD: CentsSchema.optional(),
        AUD: CentsSchema.optional(),
      })
      .refine((budget) => Object.keys(budget).length > 0, 'Must set at least one currency')
      .optional(),
  })
  .refine((limits) => Object.keys(limits).length > 0, 'Must set at least one limit');

export type Limits = z.infer<typeof LimitsSchema>;
export type Budget = Partial<Record<CurrencyCode, number>>;

/** Reads the setting that lists the currency of each market, such as {"US":"USD"}. */
export function parseMarketCurrencies(setting: string | undefined): Record<string, CurrencyCode> {
  try {
    return MarketCurrenciesSchema.parse(JSON.parse(setting || '{}'));
  } catch (cause) {
    throw new Error(`The market currencies must be JSON such as {"US":"USD"}, not ${setting}`, { cause });
  }
}

/** The path of the first field that the schema dropped, or undefined when it kept them all. */
function findDroppedField(input: unknown, kept: unknown, path: string[] = []): string[] | undefined {
  if (typeof input !== 'object' || input === null) {
    return undefined;
  }
  for (const [key, value] of Object.entries(input)) {
    const keptValue = (kept as Record<string, unknown>)[key];
    if (keptValue === undefined && value !== undefined) {
      return [...path, key];
    }
    const nested = findDroppedField(value, keptValue, [...path, key]);
    if (nested !== undefined) {
      return nested;
    }
  }
  return undefined;
}

/**
 * The engine's rule schema, but an unknown field is an error at any depth. The engine
 * ignores such fields, which for a stored rule would turn a misspelled condition or
 * cap into an offer that is open to everyone or has no cap.
 */
export const StoredRuleSchema = z.unknown().transform((input, ctx): PromoRule => {
  const parsed = PromoRuleSchema.safeParse(input);
  if (!parsed.success) {
    for (const { path, message } of parsed.error.issues) {
      ctx.addIssue({ code: 'custom', path: [...path], message });
    }
    return z.NEVER;
  }
  const dropped = findDroppedField(input, parsed.data);
  if (dropped !== undefined) {
    ctx.addIssue({ code: 'custom', path: dropped, message: 'Unknown field' });
  }
  const id = RuleIdSchema.safeParse(parsed.data.id);
  if (!id.success) {
    ctx.addIssue({ code: 'custom', path: ['id'], message: id.error.issues[0]!.message });
  }
  return parsed.data;
});

export interface RuleDefinition {
  readonly rule: PromoRule;
  readonly limits?: Limits;
}

/**
 * Runs the checks that the schemas cannot make. One invalid live rule would make every
 * quote fail, so nothing is stored or published without passing.
 */
export function validateDefinition({ rule, limits }: RuleDefinition): void {
  // Throws a DomainValidationError for a rule the engine refuses, such as tiers out of order
  const error = checkRules({ rules: [rule] }).find(({ severity }) => severity === 'ERROR');
  if (error !== undefined) {
    throw new ServiceError('INVALID_RULE', error.message);
  }

  if (limits?.budget !== undefined && rule.effect.type === 'FREE_GIFT' && rule.effect.value === undefined) {
    throw new ServiceError(
      'INVALID_RULE',
      `Rule "${rule.id}" has a budget, so its gift must state a value to charge to it`,
    );
  }
}
