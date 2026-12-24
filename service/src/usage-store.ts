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

export class UsageStore {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly tables: TableNames,
  ) {}

  async getTotal(storeId: string, ruleId: string): Promise<RuleTotal> {
    const { Item: item = {} } = await this.db.send(
      new GetCommand({ TableName: this.tables.usage, Key: keys.ruleTotal(storeId, ruleId) }),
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

  async getCustomerUses(storeId: string, customerId: string, ruleId: string): Promise<number> {
    const { Item: item } = await this.db.send(
      new GetCommand({ TableName: this.tables.usage, Key: keys.customerUse(storeId, customerId, ruleId) }),
    );
    return (item?.['used'] as number | undefined) ?? 0;
  }
}

/**
 * The update that moves a rule's counters from one published set of limits to the next.
 * It adds the difference to what is left instead of overwriting it, so uses taken while
 * the publish runs are kept. A new limit starts full, and a dropped one is removed.
 */
export function limitChange(from: Limits | undefined, to: Limits | undefined) {
  const counters = [
    { name: 'usesLeft', before: from?.totalUses, after: to?.totalUses },
    ...CURRENCIES.map((currency) => ({
      name: budgetAttribute(currency),
      before: from?.budget?.[currency],
      after: to?.budget?.[currency],
    })),
  ];
  const set: string[] = [];
  const add: string[] = [];
  const remove: string[] = [];
  const values: Record<string, number> = {};
  for (const { name, before, after } of counters) {
    if (after === undefined) {
      if (before !== undefined) {
        remove.push(name);
      }
    } else if (before === undefined) {
      set.push(`${name} = :${name}`);
      values[`:${name}`] = after;
    } else if (after !== before) {
      add.push(`${name} :${name}`);
      values[`:${name}`] = after - before;
    }
  }
  const clauses = [
    ...(set.length > 0 ? [`SET ${set.join(', ')}`] : []),
    ...(add.length > 0 ? [`ADD ${add.join(', ')}`] : []),
    ...(remove.length > 0 ? [`REMOVE ${remove.join(', ')}`] : []),
  ];
  if (clauses.length === 0) {
    return undefined;
  }
  return {
    UpdateExpression: clauses.join(' '),
    ...(Object.keys(values).length > 0 ? { ExpressionAttributeValues: values } : {}),
  };
}
