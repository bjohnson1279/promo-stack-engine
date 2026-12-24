import { GetCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { CurrencyCode } from 'promo-stack-engine';
import type { Budget, Limits } from './definition.js';
import { keys, type TableNames } from './tables.js';

const CURRENCIES: readonly CurrencyCode[] = ['USD', 'EUR', 'GBP', 'CAD', 'AUD'];

export const budgetAttribute = (currency: CurrencyCode): string => `budgetLeft_${currency}`;

export interface RuleTotal {
  /** Missing when the rule has no such limit. Below zero when a limit was lowered past its use. */
  readonly usesLeft?: number;
  readonly budgetLeft: Budget;
}

/** Only the counters that a limit still uses. A counter stays behind when its limit is dropped. */
export function leftOfLimits({ usesLeft, budgetLeft }: RuleTotal, limits: Limits | undefined): RuleTotal {
  return {
    ...(limits?.totalUses !== undefined && usesLeft !== undefined ? { usesLeft } : {}),
    budgetLeft: Object.fromEntries(
      Object.entries(budgetLeft).filter(([currency]) => limits?.budget?.[currency as CurrencyCode] !== undefined),
    ),
  };
}

export class UsageStore {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly tables: TableNames,
  ) {}

  async getTotal(storeId: string, ruleId: string, ConsistentRead = false): Promise<RuleTotal> {
    const { Item: item = {} } = await this.db.send(
      new GetCommand({ TableName: this.tables.usage, Key: keys.ruleTotal(storeId, ruleId), ConsistentRead }),
    );
    const budgetLeft: Budget = {};
    for (const currency of CURRENCIES) {
      const left: unknown = item[budgetAttribute(currency)];
      if (typeof left === 'number') {
        budgetLeft[currency] = left;
      }
    }
    return {
      ...(typeof item['usesLeft'] === 'number' ? { usesLeft: item['usesLeft'] } : {}),
      budgetLeft,
    };
  }

  async getCustomerUses(
    storeId: string,
    customerId: string,
    ruleId: string,
    ConsistentRead = false,
  ): Promise<number> {
    const { Item: item } = await this.db.send(
      new GetCommand({
        TableName: this.tables.usage,
        Key: keys.customerUse(storeId, customerId, ruleId),
        ConsistentRead,
      }),
    );
    return (item?.['used'] as number | undefined) ?? 0;
  }
}

/** The total each counter was last set up for. A counter outlives its limit, so this does too. */
export interface CountedLimits {
  readonly totalUses?: number;
  readonly budget?: Budget;
}

/**
 * The update that moves a rule's counters to a newly published set of limits.
 *
 * It adds the difference to what is left instead of overwriting it, so uses taken while
 * the publish runs are kept. A counter whose limit is dropped stays as it is, and goes on
 * from there if the limit returns. Were it to start again, a checkout from before the
 * change could give back a use that the new count never took.
 */
export function limitChange(counted: CountedLimits, limits: Limits | undefined) {
  const counters = [
    { name: 'usesLeft', before: counted.totalUses, after: limits?.totalUses },
    ...CURRENCIES.map((currency) => ({
      name: budgetAttribute(currency),
      before: counted.budget?.[currency],
      after: limits?.budget?.[currency],
    })),
  ];
  const changes = counters.flatMap(({ name, before = 0, after = before }) =>
    after === before ? [] : [{ name, change: after - before }],
  );
  const next: CountedLimits = {
    ...counted,
    ...(limits?.totalUses !== undefined ? { totalUses: limits.totalUses } : {}),
    budget: { ...counted.budget, ...limits?.budget },
  };
  return {
    counted: next,
    ...(changes.length > 0
      ? {
          update: {
            // ADD treats a missing counter as zero, so this also sets up a new one
            UpdateExpression: `ADD ${changes.map(({ name }) => `${name} :${name}`).join(', ')}`,
            ExpressionAttributeValues: Object.fromEntries(changes.map(({ name, change }) => [`:${name}`, change])),
          },
        }
      : {}),
  };
}
