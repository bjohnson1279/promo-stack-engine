import {
  DeleteCommand,
  GetCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  type DynamoDBDocumentClient,
  type ScanCommandInput,
} from '@aws-sdk/lib-dynamodb';
import type { CurrencyCode } from 'promo-stack-engine';
import { retryClashes, type CheckoutStatus, type Take } from './checkout.js';
import type { RuleHead } from './rule-store.js';
import { keys, storeOfRuleHead, type TableNames } from './tables.js';
import { budgetAttribute } from './usage-store.js';

/** A counter that does not match the checkouts on record. */
export interface Difference {
  readonly storeId: string;
  readonly ruleId: string;
  /** Set when the counter is that of one customer. */
  readonly customerId?: string;
  /** `uses`, or a budget such as `budget USD`, which is in cents. */
  readonly counter: string;
  /** What the counter says was taken. */
  readonly counted: number;
  /** What the checkouts took. A range when some changed while the counter was read. */
  readonly recorded: { readonly min: number; readonly max: number };
}

export interface FinishedCheckout {
  readonly storeId: string;
  readonly checkoutId: string;
  /** The version that was seen. If it has another one by now, it is in use again. */
  readonly version: number;
}

export interface CheckReport {
  readonly checkouts: number;
  readonly differences: readonly Difference[];
  /** Finished before the cutoff. Stores with a difference are left out, to keep the evidence. */
  readonly removable: readonly FinishedCheckout[];
}

export interface RemovalReport {
  readonly removed: number;
  /** Not reached in time. The next run goes on with them. */
  readonly left: number;
  readonly failures: readonly (FinishedCheckout & { readonly error: unknown })[];
}

interface CheckoutRow {
  readonly storeId: string;
  readonly checkoutId: string;
  readonly customerId?: string;
  readonly takes: readonly Take[];
  readonly at: string;
}

interface CustomerCount {
  readonly storeId: string;
  readonly ruleId: string;
  readonly customerId: string;
  counted: number;
  recorded: number;
  /** Changed too recently to compare. The next run does it. */
  isMoving: boolean;
}

type Key = Record<'PK' | 'SK', string>;

/** Longer than any request can run plus the most that two servers' clocks can differ. */
const SETTLE_MS = 60_000;
const DAY_MS = 86_400_000;
const REMOVALS_AT_ONCE = 5;
const MAX_ATTEMPTS = 5;

/** What a set of takes adds to each counter of its rules. */
function toAmounts(takes: readonly Take[]): Map<string, { ruleId: string; counter: string; amount: number }> {
  const amounts = new Map<string, { ruleId: string; counter: string; amount: number }>();
  for (const { ruleId, total, budget } of takes) {
    if (total) {
      amounts.set(`${ruleId} uses`, { ruleId, counter: 'uses', amount: 1 });
    }
    if (budget !== undefined) {
      const counter = `budget ${budget.currency}`;
      amounts.set(`${ruleId} ${counter}`, { ruleId, counter, amount: budget.cents });
    }
  }
  return amounts;
}

/** Compares the counters with the checkouts that moved them, and removes old checkouts. */
export class Upkeep {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly tables: TableNames,
    private readonly now: () => Date,
  ) {}

  /**
   * Checks every counter in all stores while checkouts go on.
   *
   * The counters of the rules are read first, and then the history of every checkout. A
   * history row from well before that reading is in the counter, and one from well after
   * is not. One from around that time may or may not be, so it makes the result a range.
   */
  async check(keepDays: number, settleMs = SETTLE_MS): Promise<CheckReport> {
    const startedMs = this.now().getTime();
    const taken = await this.readRuleCounters();
    const settled = new Date(startedMs - settleMs).toISOString();
    const tooLate = new Date(this.now().getTime() + settleMs).toISOString();
    const cutoff = new Date(startedMs - keepDays * DAY_MS).toISOString();

    const recorded = new Map<string, Difference['recorded'] & { storeId: string; ruleId: string; counter: string }>();
    const customers = new Map<string, CustomerCount>();
    const removable: FinishedCheckout[] = [];
    let checkouts = 0;

    const customerCount = (storeId: string, customerId: string, ruleId: string): CustomerCount => {
      const { PK, SK } = keys.customerUse(storeId, customerId, ruleId);
      const key = JSON.stringify([PK, SK]);
      const entry = customers.get(key) ?? {
        storeId, customerId, ruleId, counted: 0, recorded: 0, isMoving: false,
      };
      customers.set(key, entry);
      return entry;
    };

    const addCheckout = (rows: readonly CheckoutRow[]): void => {
      checkouts += 1;
      const { storeId } = rows[0]!;
      const last = rows.filter(({ at }) => at < settled).at(-1);
      const recent = rows.filter(({ at }) => at >= settled);
      const possible = [last, ...recent.filter(({ at }) => at <= tooLate)].map((row) => toAmounts(row?.takes ?? []));
      for (const [key, { ruleId, counter }] of new Map(possible.flatMap((amounts) => [...amounts]))) {
        const amounts = possible.map((each) => each.get(key)?.amount ?? 0);
        const id = JSON.stringify([storeId, ruleId, counter]);
        const { min, max } = recorded.get(id) ?? { min: 0, max: 0 };
        recorded.set(id, {
          storeId, ruleId, counter, min: min + Math.min(...amounts), max: max + Math.max(...amounts),
        });
      }
      for (const row of [last, ...recent]) {
        for (const { ruleId, customerLimit } of row?.takes ?? []) {
          if (customerLimit !== undefined && row?.customerId !== undefined) {
            const entry = customerCount(storeId, row.customerId, ruleId);
            entry.recorded += 1;
            entry.isMoving ||= recent.length > 0;
          }
        }
      }
    };

    // The rows of one checkout come one after another, oldest first
    let rows: CheckoutRow[] = [];
    const scan = this.scan({
      TableName: this.tables.usage,
      ProjectionExpression:
        'SK, storeId, checkoutId, ruleId, customerId, takes, #at, #status, version, updatedAt, used, removed, changedAt',
      ExpressionAttributeNames: { '#at': 'at', '#status': 'status' },
    });
    for await (const item of scan) {
      const SK = item['SK'] as string;
      if (SK.startsWith('V#')) {
        const row = item as unknown as CheckoutRow;
        if (rows[0] !== undefined && (rows[0].storeId !== row.storeId || rows[0].checkoutId !== row.checkoutId)) {
          addCheckout(rows);
          rows = [];
        }
        rows.push(row);
      } else if (SK === 'STATE') {
        const { storeId, checkoutId, version, status, updatedAt } = item as unknown as FinishedCheckout & {
          status: CheckoutStatus;
          updatedAt: string;
        };
        if (status !== 'HELD' && updatedAt < cutoff) {
          removable.push({ storeId, checkoutId, version });
        }
      } else if (SK.startsWith('RULE#')) {
        const { storeId, customerId, ruleId, used, removed = 0, changedAt } = item as {
          storeId: string; customerId: string; ruleId: string; used: number; removed?: number; changedAt: string;
        };
        const entry = customerCount(storeId, customerId, ruleId);
        entry.counted = used;
        entry.recorded += removed;
        entry.isMoving ||= changedAt >= settled;
      }
    }
    if (rows.length > 0) {
      addCheckout(rows);
    }

    const differences: Difference[] = [];
    for (const [id, { storeId, ruleId, counter, counted, removed }] of taken) {
      const { min, max } = recorded.get(id) ?? { min: 0, max: 0 };
      if (counted < min + removed || counted > max + removed) {
        differences.push({ storeId, ruleId, counter, counted, recorded: { min: min + removed, max: max + removed } });
      }
    }
    for (const [id, { storeId, ruleId, counter, min, max }] of recorded) {
      // A rule first published during the check has a minimum of zero
      if (!taken.has(id) && min > 0) {
        differences.push({ storeId, ruleId, counter, counted: 0, recorded: { min, max } });
      }
    }
    for (const { storeId, ruleId, customerId, counted, recorded: sum, isMoving } of customers.values()) {
      if (!isMoving && counted !== sum) {
        differences.push({ storeId, ruleId, customerId, counter: 'uses', counted, recorded: { min: sum, max: sum } });
      }
    }
    const differing = new Set(differences.map(({ storeId }) => storeId));
    return { checkouts, differences, removable: removable.filter(({ storeId }) => !differing.has(storeId)) };
  }

  /**
   * Removes checkouts that `check` found, with their history. What they took moves to a
   * running total for each rule and customer, so that the next check still adds up.
   */
  async remove(
    checkouts: readonly FinishedCheckout[],
    hasTime: () => boolean = () => true,
  ): Promise<RemovalReport> {
    let removed = 0;
    let next = 0;
    const failures: RemovalReport['failures'][number][] = [];
    const work = async (): Promise<void> => {
      while (next < checkouts.length && hasTime()) {
        const checkout = checkouts[next]!;
        next += 1;
        try {
          // Not `removed += await`, which would read the count before the others add to it
          if (await this.removeOne(checkout)) {
            removed += 1;
          }
        } catch (error) {
          failures.push({ ...checkout, error });
        }
      }
    };
    await Promise.all(Array.from({ length: REMOVALS_AT_ONCE }, work));
    return { removed, left: checkouts.length - next, failures };
  }

  private async removeOne({ storeId, checkoutId, version }: FinishedCheckout): Promise<boolean> {
    const TableName = this.tables.usage;
    const Key = keys.checkout(storeId, checkoutId);
    return retryClashes(async () => {
      const { Item: state } = await this.db.send(new GetCommand({ TableName, Key, ConsistentRead: true }));
      if (state?.['version'] !== version) {
        return false;
      }
      const history = await this.historyOf(storeId, checkoutId);
      const last = history.at(-1)!;
      // Only the last row still counts. The others go first, since a transaction takes 100 items at most
      for (const { PK, SK } of history.slice(0, -1)) {
        await this.db.send(new DeleteCommand({ TableName, Key: { PK, SK } }));
      }
      const updates = last.takes.flatMap(({ ruleId, customerLimit, total, budget }) => {
        const amounts = [
          ...(total ? [{ name: 'uses', amount: 1 }] : []),
          ...(budget !== undefined ? [{ name: budgetAttribute(budget.currency), amount: budget.cents }] : []),
        ].filter(({ amount }) => amount > 0);
        return [
          ...(amounts.length > 0
            ? [
                {
                  Update: {
                    TableName,
                    Key: keys.ruleRemoved(storeId, ruleId),
                    UpdateExpression: `ADD ${amounts.map(({ name }) => `${name} :${name}`).join(', ')}`,
                    ExpressionAttributeValues: Object.fromEntries(
                      amounts.map(({ name, amount }) => [`:${name}`, amount]),
                    ),
                  },
                },
              ]
            : []),
          ...(customerLimit !== undefined && last.customerId !== undefined
            ? [
                {
                  Update: {
                    TableName,
                    Key: keys.customerUse(storeId, last.customerId, ruleId),
                    UpdateExpression: 'ADD removed :one',
                    ExpressionAttributeValues: { ':one': 1 },
                  },
                },
              ]
            : []),
        ];
      });
      await this.db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Delete: {
                TableName,
                Key,
                ConditionExpression: 'version = :version',
                ExpressionAttributeValues: { ':version': version },
              },
            },
            { Delete: { TableName, Key: { PK: last.PK, SK: last.SK } } },
            ...updates,
          ],
        }),
      );
      return true;
    });
  }

  private async historyOf(storeId: string, checkoutId: string): Promise<(CheckoutRow & Key)[]> {
    const rows: (CheckoutRow & Key)[] = [];
    let ExclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const page = await this.db.send(
        new QueryCommand({
          TableName: this.tables.usage,
          KeyConditionExpression: 'PK = :pk AND begins_with(SK, :v)',
          ExpressionAttributeValues: { ':pk': keys.checkout(storeId, checkoutId).PK, ':v': 'V#' },
          ConsistentRead: true,
          ...(ExclusiveStartKey !== undefined ? { ExclusiveStartKey } : {}),
        }),
      );
      rows.push(...((page.Items ?? []) as (CheckoutRow & Key)[]));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey !== undefined);
    return rows;
  }

  /** What the counters of every rule say was taken, and how much of that belongs to removed checkouts. */
  private async readRuleCounters() {
    const counters = new Map<
      string,
      { storeId: string; ruleId: string; counter: string; counted: number; removed: number }
    >();
    const heads = this.scan({
      TableName: this.tables.rules,
      // Only a rule that was published has this
      FilterExpression: 'attribute_exists(counted)',
      ProjectionExpression: 'PK, ruleId',
    });
    for await (const { PK, ruleId } of heads) {
      const storeId = storeOfRuleHead(PK as string);
      const { limits = {}, total, removed } = await this.readRuleCounter(storeId, ruleId as string);
      const add = (counter: string, limit: number, left: unknown, gone: unknown) => {
        counters.set(JSON.stringify([storeId, ruleId, counter]), {
          storeId,
          ruleId: ruleId as string,
          counter,
          counted: limit - Number(left ?? 0),
          removed: Number(gone ?? 0),
        });
      };
      if (limits.totalUses !== undefined) {
        add('uses', limits.totalUses, total['usesLeft'], removed['uses']);
      }
      for (const [currency, cents] of Object.entries(limits.budget ?? {}) as [CurrencyCode, number][]) {
        const name = budgetAttribute(currency);
        add(`budget ${currency}`, cents, total[name], removed[name]);
      }
    }
    return counters;
  }

  /** A publish changes the limits and the counter together, so both must come from the same revision. */
  private async readRuleCounter(storeId: string, ruleId: string) {
    const get = async (TableName: string, Key: Key): Promise<Record<string, unknown>> =>
      (await this.db.send(new GetCommand({ TableName, Key, ConsistentRead: true }))).Item ?? {};
    const getHead = async () =>
      (await get(this.tables.rules, keys.ruleHead(storeId, ruleId))) as unknown as RuleHead;
    let head = await getHead();
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      const total = await get(this.tables.usage, keys.ruleTotal(storeId, ruleId));
      const removed = await get(this.tables.usage, keys.ruleRemoved(storeId, ruleId));
      const after = await getHead();
      if (after.revision === head.revision) {
        return { limits: head.counted, total, removed };
      }
      head = after;
    }
    throw new Error(`Rule "${ruleId}" keeps changing, so its counters cannot be checked`);
  }

  private async *scan(input: ScanCommandInput): AsyncGenerator<Record<string, unknown>> {
    let ExclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const page = await this.db.send(
        new ScanCommand({
          ...input,
          ConsistentRead: true,
          ...(ExclusiveStartKey !== undefined ? { ExclusiveStartKey } : {}),
        }),
      );
      yield* page.Items ?? [];
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey !== undefined);
  }
}
