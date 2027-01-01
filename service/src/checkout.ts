import { createHash } from 'node:crypto';
import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  type DynamoDBDocumentClient,
  type TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb';
import type { CurrencyCode, Money, PromoEvaluationResult } from 'promo-stack-engine';
import type { RuleDefinition } from './definition.js';
import { ServiceError } from './errors.js';
import {
  budgetCost,
  priceCart,
  toCents,
  visibleRejections,
  type Cart,
  type UnavailableRule,
  type UsageReader,
} from './quote.js';
import type { Caller, LiveRulesCache } from './rule-store.js';
import { HELD_BUCKET, HELD_INDEX, keys, type TableNames } from './tables.js';
import { budgetAttribute, type UsageStore } from './usage-store.js';

export const HOLD_MINUTES = 15;

export type CartRequest = Omit<Cart, 'asOf'>;

export interface Quote extends Omit<PromoEvaluationResult, 'auditTrail'> {
  readonly unavailable: readonly UnavailableRule[];
}

export interface HoldRequest {
  readonly cart: CartRequest;
  /** What the shopper agreed to. A hold is refused if the cart now comes to anything else. */
  readonly expected: {
    readonly grandTotal: Money;
    readonly earnedGifts: readonly { readonly sku: string; readonly quantity: number }[];
  };
}

/** What a checkout took from one rule's counters. Giving it back reverses exactly this. */
export interface Take {
  readonly ruleId: string;
  /** Set when the rule was limited per customer: the limit at that moment. */
  readonly customerLimit?: number;
  readonly total: boolean;
  readonly budget?: { readonly currency: CurrencyCode; readonly cents: number };
}

export type CheckoutStatus = 'HELD' | 'CONFIRMED' | 'EXPIRED' | 'RELEASED';

interface CheckoutState {
  readonly storeId: string;
  readonly checkoutId: string;
  readonly status: CheckoutStatus;
  /** Goes up on every change, and guards against two changes at once. */
  readonly version: number;
  /** The version at which the current hold was made. Callers name it to confirm or release that hold. */
  readonly revision: number;
  readonly requestHash: string;
  readonly request: HoldRequest;
  readonly quote: Quote;
  readonly takes: readonly Take[];
  readonly expiresAt: string;
  readonly updatedAt: string;
  readonly updatedBy: string;
}

export type CheckoutView = Pick<CheckoutState, 'checkoutId' | 'status' | 'revision' | 'expiresAt' | 'quote'>;

export interface ExpiryReport {
  readonly expired: number;
  /** Holds that were confirmed, released, or renewed before they could be expired. */
  readonly skipped: number;
  readonly failures: readonly { readonly storeId: string; readonly checkoutId: string; readonly error: unknown }[];
}

type TransactItems = NonNullable<TransactWriteCommandInput['TransactItems']>;

const MAX_ATTEMPTS = 8;
const EXPIRY_BATCH = 10;

const toView = ({ checkoutId, status, revision, expiresAt, quote }: CheckoutState): CheckoutView => ({
  checkoutId, status, revision, expiresAt, quote,
});

/** The takes that are counted right now. An expired or released checkout has given its own back. */
const activeTakes = (state: CheckoutState | undefined): readonly Take[] =>
  state !== undefined && (state.status === 'HELD' || state.status === 'CONFIRMED') ? state.takes : [];

function toTakes(result: Quote, definitions: readonly RuleDefinition[]): Take[] {
  const limitsById = new Map(definitions.map(({ rule, limits }) => [rule.id, limits]));
  return result.ruleDiscounts.flatMap((applied): Take[] => {
    const limits = limitsById.get(applied.ruleId);
    if (limits === undefined) {
      return [];
    }
    return [
      {
        ruleId: applied.ruleId,
        ...(limits.usesPerCustomer !== undefined ? { customerLimit: limits.usesPerCustomer } : {}),
        total: limits.totalUses !== undefined,
        ...(limits.budget !== undefined
          ? { budget: { currency: result.currency, cents: budgetCost(applied) } }
          : {}),
      },
    ];
  });
}

function matchesExpected(quote: Quote, { grandTotal, earnedGifts }: HoldRequest['expected']): boolean {
  const countBySku = (gifts: HoldRequest['expected']['earnedGifts']) => {
    const counts = new Map<string, number>();
    for (const { sku, quantity } of gifts) counts.set(sku, (counts.get(sku) ?? 0) + quantity);
    return counts;
  };
  const earned = countBySku(quote.earnedGifts);
  const agreed = countBySku(earnedGifts);
  return (
    quote.grandTotal.currency === grandTotal.currency &&
    toCents(quote.grandTotal.amount) === toCents(grandTotal.amount) &&
    earned.size === agreed.size &&
    [...earned].every(([sku, quantity]) => agreed.get(sku) === quantity)
  );
}

/** The checkout changed while its cart was being priced, so the price may count its uses twice. */
class StaleCheckoutError extends Error {}

/**
 * Whether a transaction lost to another one. Either a condition no longer held or both
 * touched an item at the same moment. Reading again shows which, so both are retried.
 */
function isClash(error: unknown): boolean {
  return (
    error instanceof StaleCheckoutError ||
    (error instanceof TransactionCanceledException &&
      (error.CancellationReasons ?? []).some(
        ({ Code }) => Code === 'ConditionalCheckFailed' || Code === 'TransactionConflict',
      ))
  );
}

export async function retryClashes<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (!isClash(error)) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.random() * Math.min(400, 10 * 2 ** attempt)));
    }
  }
  throw new ServiceError('BUSY', 'Too many checkouts are using the same offer right now. Send the request again');
}

/**
 * Quotes carts, and counts the uses of limited rules.
 *
 * A checkout and every counter it touches change in one DynamoDB transaction, and each
 * counter is checked by the write that changes it. Two checkouts can therefore never
 * both take the last use, whatever the timing.
 */
export class CheckoutService {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly tables: TableNames,
    private readonly live: LiveRulesCache,
    private readonly usage: UsageStore,
    private readonly now: () => Date,
  ) {}

  /** Prices a cart and counts nothing. Name the checkout so that its own hold does not count against it. */
  async quote(storeId: string, cart: CartRequest, checkoutId?: string): Promise<Quote> {
    const own = checkoutId !== undefined ? await this.find(storeId, checkoutId) : undefined;
    return (await this.price(storeId, cart, own, false)).quote;
  }

  /**
   * Takes the uses and budget that a cart needs, for 15 minutes. A repeated request gets
   * the same hold. A changed cart replaces the hold and takes only the difference.
   */
  async hold(caller: Caller, checkoutId: string, request: HoldRequest): Promise<CheckoutView> {
    const requestHash = createHash('sha256').update(JSON.stringify(request)).digest('hex');
    return retryClashes(async () => {
      const current = await this.find(caller.storeId, checkoutId);
      if (current?.status === 'CONFIRMED') {
        throw new ServiceError('CHECKOUT_CONFIRMED', `Checkout "${checkoutId}" is already confirmed`);
      }
      if (
        current?.status === 'HELD' &&
        current.requestHash === requestHash &&
        current.expiresAt > this.now().toISOString()
      ) {
        return toView(current);
      }
      const { quote, takes } = await this.price(caller.storeId, request.cart, current, true);
      if (!matchesExpected(quote, request.expected)) {
        await this.assertUnchanged(caller.storeId, checkoutId, current);
        throw new ServiceError('PRICE_CHANGED', 'The cart no longer comes to the expected total and gifts', { quote });
      }
      const at = this.now();
      const version = (current?.version ?? 0) + 1;
      const next: CheckoutState = {
        storeId: caller.storeId,
        checkoutId,
        status: 'HELD',
        version,
        revision: version,
        requestHash,
        request,
        quote,
        takes,
        expiresAt: new Date(at.getTime() + HOLD_MINUTES * 60_000).toISOString(),
        updatedAt: at.toISOString(),
        updatedBy: caller.actor,
      };
      await this.change(current, next);
      return toView(next);
    });
  }

  /**
   * Keeps the uses of a hold for good. Confirming twice is the same as once. If the hold
   * has already been expired, its uses are taken again, but only at the same price.
   */
  async confirm(caller: Caller, checkoutId: string, revision: number): Promise<CheckoutView> {
    return retryClashes(async () => {
      const current = await this.getAt(caller.storeId, checkoutId, revision);
      if (current.status === 'CONFIRMED') {
        return toView(current);
      }
      if (current.status === 'RELEASED') {
        throw new ServiceError('CHECKOUT_RELEASED', `Checkout "${checkoutId}" was released. Make a new hold`);
      }
      let { quote, takes } = current;
      if (current.status === 'EXPIRED') {
        ({ quote, takes } = await this.price(caller.storeId, current.request.cart, current, true));
        if (!matchesExpected(quote, current.request.expected)) {
          await this.assertUnchanged(caller.storeId, checkoutId, current);
          throw new ServiceError('HOLD_EXPIRED', 'The hold ran out, and the cart now comes to another price', { quote });
        }
      }
      const next = this.step(current, caller.actor, { status: 'CONFIRMED', quote, takes });
      await this.change(current, next);
      return toView(next);
    });
  }

  /** Gives the uses back, before or after confirmation. Releasing twice is the same as once. */
  async release(caller: Caller, checkoutId: string, revision: number): Promise<CheckoutView> {
    return retryClashes(async () => {
      const current = await this.getAt(caller.storeId, checkoutId, revision);
      if (current.status === 'RELEASED') {
        return toView(current);
      }
      // An expired hold has nothing left to give back, but it must not be confirmed late any more
      const next = this.step(current, caller.actor, { status: 'RELEASED' });
      await this.change(current, next);
      return toView(next);
    });
  }

  /** Gives back the uses of every hold that ran out, in all stores. Meant to run about once a minute. */
  async expireHolds(): Promise<ExpiryReport> {
    const cutoff = this.now().toISOString();
    let expired = 0;
    let skipped = 0;
    const failures: ExpiryReport['failures'][number][] = [];
    let ExclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const page = await this.db.send(
        new QueryCommand({
          TableName: this.tables.usage,
          IndexName: HELD_INDEX,
          KeyConditionExpression: 'heldBucket = :held AND expiresAt <= :cutoff',
          ExpressionAttributeValues: { ':held': HELD_BUCKET, ':cutoff': cutoff },
          ...(ExclusiveStartKey !== undefined ? { ExclusiveStartKey } : {}),
        }),
      );
      const due = (page.Items ?? []) as Pick<CheckoutState, 'storeId' | 'checkoutId'>[];
      for (let i = 0; i < due.length; i += EXPIRY_BATCH) {
        await Promise.all(
          due.slice(i, i + EXPIRY_BATCH).map(async ({ storeId, checkoutId }) => {
            try {
              if (await this.expire(storeId, checkoutId, cutoff)) {
                expired += 1;
              } else {
                skipped += 1;
              }
            } catch (error) {
              // One bad checkout must not keep the others from expiring
              failures.push({ storeId, checkoutId, error });
            }
          }),
        );
      }
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey !== undefined);
    return { expired, skipped, failures };
  }

  private async expire(storeId: string, checkoutId: string, cutoff: string): Promise<boolean> {
    return retryClashes(async () => {
      // The index lags behind, so the checkout itself decides
      const current = await this.find(storeId, checkoutId);
      if (current?.status !== 'HELD' || current.expiresAt > cutoff) {
        return false;
      }
      await this.change(current, this.step(current, 'expiry', { status: 'EXPIRED' }));
      return true;
    });
  }

  private step(
    current: CheckoutState,
    actor: string,
    changes: Partial<Pick<CheckoutState, 'status' | 'quote' | 'takes'>>,
  ): CheckoutState {
    return {
      ...current,
      ...changes,
      version: current.version + 1,
      updatedAt: this.now().toISOString(),
      updatedBy: actor,
    };
  }

  private async find(storeId: string, checkoutId: string): Promise<CheckoutState | undefined> {
    const { Item: item } = await this.db.send(
      new GetCommand({ TableName: this.tables.usage, Key: keys.checkout(storeId, checkoutId), ConsistentRead: true }),
    );
    return item as CheckoutState | undefined;
  }

  /**
   * Runs before a refusal over the price. The same request sent twice at once can read the
   * checkout before its twin's hold and the counters after it, and so find the offer used
   * up by itself. A refusal writes nothing, so no condition would catch that.
   */
  private async assertUnchanged(storeId: string, checkoutId: string, seen: CheckoutState | undefined): Promise<void> {
    if ((await this.find(storeId, checkoutId))?.version !== seen?.version) {
      throw new StaleCheckoutError();
    }
  }

  private async getAt(storeId: string, checkoutId: string, revision: number): Promise<CheckoutState> {
    const state = await this.find(storeId, checkoutId);
    if (state === undefined) {
      throw new ServiceError('CHECKOUT_NOT_FOUND', `Checkout "${checkoutId}" has no hold`);
    }
    if (state.revision !== revision) {
      throw new ServiceError('HOLD_CHANGED', `Checkout "${checkoutId}" has a newer hold than revision ${revision}`);
    }
    return state;
  }

  /** Prices a cart as if what `own` holds were still free. */
  private async price(
    storeId: string,
    request: CartRequest,
    own: CheckoutState | undefined,
    consistent: boolean,
  ): Promise<{ quote: Quote; takes: Take[] }> {
    const ownTakes = new Map(activeTakes(own).map((take) => [take.ruleId, take]));
    const reader: UsageReader = {
      getTotal: async (ruleId) => {
        const { usesLeft, budgetLeft } = await this.usage.getTotal(storeId, ruleId, consistent);
        const take = ownTakes.get(ruleId);
        return {
          ...(usesLeft !== undefined ? { usesLeft: usesLeft + (take?.total ? 1 : 0) } : {}),
          budgetLeft:
            take?.budget !== undefined
              ? {
                  ...budgetLeft,
                  [take.budget.currency]: (budgetLeft[take.budget.currency] ?? 0) + take.budget.cents,
                }
              : budgetLeft,
        };
      },
      getCustomerUses: async (customerId, ruleId) => {
        const used = await this.usage.getCustomerUses(storeId, customerId, ruleId, consistent);
        const isOwn =
          ownTakes.get(ruleId)?.customerLimit !== undefined && own?.request.cart.customer?.id === customerId;
        return used - (isOwn ? 1 : 0);
      },
    };
    const definitions = await this.live.get(storeId);
    // The time is the server's, so a caller cannot reach an offer that is over
    const cart = { ...request, asOf: this.now().toISOString() };
    const { result, unavailable } = await priceCart(cart, definitions, reader);
    // The audit trail names every live rule, so it stays here
    const { auditTrail: _auditTrail, ...totals } = result;
    const quote = {
      ...totals,
      rejectedPromos: visibleRejections(result, definitions, request.codes),
      unavailable,
    };
    return { quote, takes: toTakes(quote, definitions) };
  }

  /** Writes a checkout, one history row, and the net change to every counter, all or nothing. */
  private async change(current: CheckoutState | undefined, next: CheckoutState): Promise<void> {
    const { storeId, checkoutId, version, status, updatedAt, updatedBy } = next;
    const TransactItems: TransactItems = [
      {
        Put: {
          TableName: this.tables.usage,
          Item: {
            ...next,
            ...keys.checkout(storeId, checkoutId),
            // Undefined is left out, which takes the checkout off the index
            heldBucket: status === 'HELD' ? HELD_BUCKET : undefined,
          },
          ...(current !== undefined
            ? {
                ConditionExpression: 'version = :version',
                ExpressionAttributeValues: { ':version': current.version },
              }
            : { ConditionExpression: 'attribute_not_exists(PK)' }),
        },
      },
      {
        Put: {
          TableName: this.tables.usage,
          Item: {
            ...keys.checkoutHistory(storeId, checkoutId, version),
            storeId,
            checkoutId,
            status,
            customerId: next.request.cart.customer?.id,
            // What is counted from here on. The difference to the row before is what changed
            takes: activeTakes(next),
            at: updatedAt,
            by: updatedBy,
          },
          ConditionExpression: 'attribute_not_exists(PK)',
        },
      },
      ...this.counterUpdates(current, next),
    ];
    await this.db.send(new TransactWriteCommand({ TransactItems }));
  }

  private counterUpdates(current: CheckoutState | undefined, next: CheckoutState): TransactItems {
    interface Change {
      ruleId: string;
      uses: number;
      cents: Map<CurrencyCode, number>;
    }
    const customers = new Map<string, { customerId: string; ruleId: string; uses: number; limit: number }>();
    const totals = new Map<string, Change>();

    const count = (state: CheckoutState | undefined, sign: 1 | -1) => {
      const customerId = state?.request.cart.customer?.id;
      for (const { ruleId, customerLimit, total, budget } of activeTakes(state)) {
        if (customerLimit !== undefined && customerId !== undefined) {
          const key = JSON.stringify([customerId, ruleId]);
          const entry = customers.get(key) ?? { customerId, ruleId, uses: 0, limit: customerLimit };
          customers.set(key, { ...entry, uses: entry.uses + sign, limit: customerLimit });
        }
        const change = totals.get(ruleId) ?? { ruleId, uses: 0, cents: new Map() };
        change.uses += total ? sign : 0;
        if (budget !== undefined) {
          change.cents.set(budget.currency, (change.cents.get(budget.currency) ?? 0) + sign * budget.cents);
        }
        totals.set(ruleId, change);
      }
    };
    count(current, -1);
    count(next, 1);

    const TableName = this.tables.usage;
    const updates: TransactItems = [];
    for (const { customerId, ruleId, uses, limit } of customers.values()) {
      if (uses !== 0) {
        const values = {
          ':uses': uses,
          ':storeId': next.storeId,
          ':customerId': customerId,
          ':ruleId': ruleId,
          ':at': next.updatedAt,
        };
        updates.push({
          Update: {
            TableName,
            Key: keys.customerUse(next.storeId, customerId, ruleId),
            UpdateExpression:
              'ADD used :uses SET storeId = :storeId, customerId = :customerId, ruleId = :ruleId, changedAt = :at',
            ...(uses > 0
              ? {
                  ConditionExpression: 'attribute_not_exists(used) OR used < :limit',
                  ExpressionAttributeValues: { ...values, ':limit': limit },
                }
              : { ExpressionAttributeValues: values }),
          },
        });
      }
    }
    for (const { ruleId, uses, cents } of totals.values()) {
      const changes = [
        { name: 'usesLeft', taken: uses },
        ...[...cents].map(([currency, taken]) => ({ name: budgetAttribute(currency), taken })),
      ].filter(({ taken }) => taken !== 0);
      if (changes.length === 0) {
        continue;
      }
      // Only taking is checked. Giving back must work even when a lowered limit is already overspent
      const taking = changes.filter(({ taken }) => taken > 0);
      updates.push({
        Update: {
          TableName,
          Key: keys.ruleTotal(next.storeId, ruleId),
          UpdateExpression: `ADD ${changes.map(({ name }) => `${name} :${name}`).join(', ')}`,
          ...(taking.length > 0
            ? { ConditionExpression: taking.map(({ name }) => `${name} >= :${name}_taken`).join(' AND ') }
            : {}),
          ExpressionAttributeValues: Object.fromEntries([
            ...changes.map(({ name, taken }) => [`:${name}`, -taken]),
            ...taking.map(({ name, taken }) => [`:${name}_taken`, taken]),
          ]),
        },
      });
    }
    return updates;
  }
}
