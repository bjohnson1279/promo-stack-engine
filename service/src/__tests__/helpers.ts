import { randomUUID } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { FastifyInstance } from 'fastify';
import { ROUTES, type Permission } from '../access.js';
import { buildApp, type AppOptions } from '../app.js';
import { createLocalTables, keys, type TableNames } from '../tables.js';

export const NOW = '2026-06-15T12:00:00.000Z';
export const tables = { rules: 'test-promo-rules', usage: 'test-promo-usage' };
export const connection = {
  endpoint: process.env['DYNAMODB_ENDPOINT'] ?? 'http://127.0.0.1:8000',
  region: 'local',
  credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
};
export const client = new DynamoDBClient(connection);
export const db = DynamoDBDocumentClient.from(client);

export const usd = (amount: string) => ({ amount, currency: 'USD' });

export const percentOff = (id: string, percent: string, extra: object = {}) => ({
  id, name: `${percent}% off`, priority: 10, stackable: true, effect: { type: 'PERCENT_OFF_ORDER', percent }, ...extra,
});

/** One $100.00 item with free shipping, so a percentage reads as dollars. */
export const cart = (extra: object = {}) => ({
  market: 'US',
  currency: 'USD',
  shippingCost: usd('0.00'),
  items: [{ sku: 'A', quantity: 1, unitPrice: usd('100.00') }],
  ...extra,
});

export interface Harness {
  readonly storeId: string;
  readonly app: FastifyInstance;
  post(path: string, payload?: object): Promise<{ status: number; body: any }>;
  put(path: string, payload: object): Promise<{ status: number; body: any }>;
  get(path: string): Promise<{ status: number; body: any }>;
  /** Creates a rule and puts it live. */
  live(rule: { id: string }, limits?: object): Promise<any>;
  /** Moves the counters directly, as if other checkouts had taken this much. */
  take(ruleId: string, changes: { uses?: number; cents?: number }): Promise<void>;
  setCustomerUses(customerId: string, ruleId: string, used: number): Promise<void>;
}

/** An app on its own store, so that tests never see each other's rules. */
export async function startApp(options: {
  storeId?: string;
  /** Set for a job that covers all stores and would change those of other tests. */
  tables?: TableNames;
  now?: () => Date;
  permissions?: readonly Permission[];
  marketCurrencies?: NonNullable<AppOptions['marketCurrencies']>;
} = {}): Promise<Harness> {
  const own = options.tables ?? tables;
  await createLocalTables(client, own);
  const storeId = options.storeId ?? `store-${randomUUID()}`;
  const app = await buildApp({
    client,
    tables: own,
    identify: () => ({ storeId, actor: 'brenda', permissions: options.permissions ?? Object.values(ROUTES) }),
    now: options.now ?? (() => new Date(NOW)),
    marketCurrencies: options.marketCurrencies ?? {},
  });
  const call = async (method: 'GET' | 'POST' | 'PUT', path: string, payload?: object) => {
    const res = await app.inject({ method, url: `/v1/${path}`, ...(payload !== undefined ? { payload } : {}) });
    return { status: res.statusCode, body: res.json() };
  };
  const update = (Key: Record<string, string>, UpdateExpression: string, ExpressionAttributeValues: object) =>
    db.send(new UpdateCommand({ TableName: own.usage, Key, UpdateExpression, ExpressionAttributeValues }));
  return {
    storeId,
    app,
    get: (path) => call('GET', path),
    post: (path, payload) => call('POST', path, payload),
    put: (path, payload) => call('PUT', path, payload),
    async live(rule, limits) {
      const created = await call('POST', 'rules', { rule, ...(limits !== undefined ? { limits } : {}) });
      if (created.status !== 201) {
        throw new Error(JSON.stringify(created.body));
      }
      return (await call('POST', `rules/${rule.id}/publish`, { revision: created.body.revision })).body;
    },
    async take(ruleId, { uses, cents }) {
      if (uses !== undefined) {
        await update(keys.ruleTotal(storeId, ruleId), 'ADD usesLeft :n', { ':n': -uses });
      }
      if (cents !== undefined) {
        await update(keys.ruleTotal(storeId, ruleId), 'ADD budgetLeft_USD :n', { ':n': -cents });
      }
    },
    async setCustomerUses(customerId, ruleId, used) {
      await update(keys.customerUse(storeId, customerId, ruleId), 'SET used = :n', { ':n': used });
    },
  };
}
