import { App } from 'aws-cdk-lib';
import { parseMarketCurrencies } from '../../service/src/definition.js';
import { PromoStack, type Stage } from '../lib/promo-stack.js';

const app = new App();
// An object in cdk.json, or JSON text from the command line
const marketCurrencies = app.node.tryGetContext('marketCurrencies');
const stage = app.node.tryGetContext('stage') ?? 'dev';
if (stage !== 'dev' && stage !== 'production') {
  throw new Error(`The stage must be "dev" or "production", not "${stage}"`);
}

const keepCheckoutDays = Number(app.node.tryGetContext('keepCheckoutDays'));
if (!Number.isInteger(keepCheckoutDays) || keepCheckoutDays < 1) {
  throw new Error('keepCheckoutDays must be a whole number of days, at least 1');
}

new PromoStack(app, `Promo-${stage}`, {
  stage: stage satisfies Stage,
  storeId: app.node.tryGetContext('store') ?? 'main',
  alarmEmail: app.node.tryGetContext('alarmEmail'),
  marketCurrencies: parseMarketCurrencies(
    typeof marketCurrencies === 'object' ? JSON.stringify(marketCurrencies) : marketCurrencies,
  ),
  keepCheckoutDays,
  description: 'Promo rules, usage limits, and budgets',
  terminationProtection: stage === 'production',
  tags: { app: 'promo', stage },
});
