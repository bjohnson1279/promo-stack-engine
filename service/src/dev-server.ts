/**
 * Runs the service on this machine against a local DynamoDB. Every request is treated
 * as one fixed user, so it listens on 127.0.0.1 only and refuses a real AWS endpoint.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { buildApp } from './app.js';
import { createLocalTables } from './tables.js';

const endpoint = process.env['DYNAMODB_ENDPOINT'] ?? 'http://127.0.0.1:8000';
if (!['127.0.0.1', 'localhost'].includes(new URL(endpoint).hostname)) {
  throw new Error(`The dev server only works with a local DynamoDB, not ${endpoint}`);
}

const client = new DynamoDBClient({
  endpoint,
  region: 'local',
  credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
});
const tables = { rules: 'promo-rules', usage: 'promo-usage' };
await createLocalTables(client, tables);

const app = await buildApp({
  client,
  tables,
  identify: () => ({ storeId: 'dev', actor: 'local-developer' }),
  logger: true,
});
await app.listen({ host: '127.0.0.1', port: Number(process.env['PORT'] ?? 3001) });
