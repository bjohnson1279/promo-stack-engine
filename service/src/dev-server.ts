/**
 * Runs the service on this machine against a local DynamoDB. Every request is treated
 * as one fixed user, so it listens on 127.0.0.1 only and refuses a real AWS endpoint.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { ROUTES } from './access.js';
import { buildApp, buildServices } from './app.js';
import { parseMarketCurrencies } from './definition.js';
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
  identify: () => ({ storeId: 'dev', actor: 'local-developer', permissions: Object.values(ROUTES) }),
  marketCurrencies: parseMarketCurrencies(process.env['MARKET_CURRENCIES'] ?? '{"US":"USD"}'),
  logger: true,
});

const { checkouts } = buildServices({ client, tables });
setInterval(() => {
  checkouts.expireHolds().then(
    ({ expired, skipped, failures }) => {
      app.log.info({ expired, skipped, failed: failures.length }, 'Expired holds');
      for (const { error, ...hold } of failures) app.log.error({ err: error, ...hold }, 'Could not expire a hold');
    },
    (error: unknown) => app.log.error({ err: error }, 'Could not expire holds'),
  );
}, 60_000).unref();

await app.listen({ host: '127.0.0.1', port: Number(process.env['PORT'] ?? 3001) });
