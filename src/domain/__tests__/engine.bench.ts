import { performance } from 'node:perf_hooks';
import { Decimal } from 'decimal.js';
import { calculate, diff } from '../engine.js';
import { prorateLargestRemainder } from '../prorate.js';
import type { CartItem, PromoEvaluationInput, PromoRule } from '../types.js';

const AS_OF = '2026-06-15T12:00:00.000Z';

function buildItems(count: number): CartItem[] {
  const categories = ['shoes', 'apparel', 'accessories'] as const;
  const tagSets = [['new'], ['sale'], ['clearance'], ['vip', 'new']] as const;

  return Array.from({ length: count }, (_, idx) => ({
    sku: `SKU-${String(idx + 1).padStart(3, '0')}`,
    quantity: (idx % 4) + 1,
    unitPrice: { amount: `${12 + (idx % 15) * 5}.99`, currency: 'USD' as const },
    category: categories[idx % categories.length]!,
    tags: tagSets[idx % tagSets.length]!,
  }));
}

function buildRules(count: number, skuCount: number): PromoRule[] {
  const rules: PromoRule[] = [];
  for (let i = 0; i < count; i += 1) {
    const id = `RULE-${String(i + 1).padStart(3, '0')}`;
    const mod = i % 5;
    if (mod === 0) {
      rules.push({
        id,
        name: `Order percent ${i}`,
        priority: i * 5,
        stackable: true,
        ...(i < 4 ? { exclusivityGroup: 'ORDER_PCT' } : {}),
        excludes: { tags: ['clearance'] },
        effect: {
          type: 'PERCENT_OFF_ORDER',
          percent: '10',
          maxDiscount: { amount: '50.00', currency: 'USD' },
        },
      });
    } else if (mod === 1) {
      rules.push({
        id,
        name: `Order fixed ${i}`,
        priority: i * 5,
        stackable: true,
        minSubtotal: { amount: '25.00', currency: 'USD' },
        effect: { type: 'FIXED_OFF_ORDER', amount: { amount: '5.00', currency: 'USD' } },
      });
    } else if (mod === 2) {
      const targetSku = `SKU-${String((i % skuCount) + 1).padStart(3, '0')}`;
      rules.push({
        id,
        name: `SKU percent ${i}`,
        priority: i * 5,
        stackable: true,
        appliesTo: { categories: ['shoes', 'apparel'] },
        effect: { type: 'PERCENT_OFF_SKU', targetSkus: [targetSku], percent: '15' },
      });
    } else if (mod === 3) {
      const sku = `SKU-${String((i % skuCount) + 1).padStart(3, '0')}`;
      rules.push({
        id,
        name: `BOGO ${i}`,
        priority: i * 5,
        stackable: true,
        effect: {
          type: 'BOGO',
          buySku: sku,
          buyQuantity: 1,
          getSku: sku,
          getQuantity: 1,
          discountPercent: '50',
        },
      });
    } else {
      rules.push({
        id,
        name: `Free shipping ${i}`,
        priority: i * 5,
        stackable: true,
        exclusivityGroup: 'SHIPPING',
        effect: { type: 'FREE_SHIPPING' },
      });
    }
  }
  return rules;
}

const smallInput: PromoEvaluationInput = {
  market: 'US',
  currency: 'USD',
  asOf: AS_OF,
  shippingCost: { amount: '9.95', currency: 'USD' },
  items: buildItems(3),
  rules: buildRules(4, 3),
};

const mediumItems = buildItems(12);
const mediumLegacyRules = buildRules(15, 12);
const mediumCandidateRules: PromoRule[] = [
  ...mediumLegacyRules.slice(0, 12),
  {
    id: 'CANDIDATE-EXTRA-5',
    name: 'Extra $5 off',
    priority: 12,
    stackable: true,
    effect: { type: 'FIXED_OFF_ORDER', amount: { amount: '5.00', currency: 'USD' } },
  },
];

const mediumInput: PromoEvaluationInput = {
  market: 'US',
  currency: 'USD',
  asOf: AS_OF,
  shippingCost: { amount: '12.50', currency: 'USD' },
  items: mediumItems,
  rules: mediumLegacyRules,
};

const largeInput: PromoEvaluationInput = {
  market: 'US',
  currency: 'USD',
  asOf: AS_OF,
  shippingCost: { amount: '24.99', currency: 'USD' },
  items: buildItems(50),
  rules: buildRules(40, 50),
};

const prorationTargets50 = buildItems(50).map((item) => ({
  sku: item.sku,
  weight: new Decimal(item.unitPrice.amount).mul(item.quantity),
}));
const prorationAmount = new Decimal('137.43');

interface BenchSummary {
  readonly name: string;
  readonly iterations: number;
  readonly opsPerSec: number;
  readonly meanMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx] ?? 0;
}

function runBench(name: string, fn: () => unknown, warmup = 100, iterations = 1000): BenchSummary {
  for (let i = 0; i < warmup; i += 1) {
    fn();
  }

  const samples = new Array<number>(iterations);
  let totalMs = 0;
  for (let i = 0; i < iterations; i += 1) {
    const t0 = performance.now();
    fn();
    const dt = performance.now() - t0;
    samples[i] = dt;
    totalMs += dt;
  }

  samples.sort((a, b) => a - b);
  const meanMs = totalMs / iterations;
  const opsPerSec = meanMs > 0 ? 1000 / meanMs : Number.POSITIVE_INFINITY;

  return {
    name,
    iterations,
    opsPerSec,
    meanMs,
    p50Ms: percentile(samples, 50),
    p95Ms: percentile(samples, 95),
    p99Ms: percentile(samples, 99),
  };
}

const results: BenchSummary[] = [
  runBench('calculate() — small cart (3 items, 4 rules)', () => calculate(smallInput), 200, 2000),
  runBench('calculate() — medium cart (12 items, 15 rules)', () => calculate(mediumInput), 100, 1000),
  runBench('calculate() — large cart (50 items, 40 rules)', () => calculate(largeInput), 50, 300),
  runBench(
    'diff() — shadow validation (12 items, 15 vs 13 rules)',
    () =>
      diff(
        {
          market: 'US',
          currency: 'USD',
          asOf: AS_OF,
          shippingCost: { amount: '12.50', currency: 'USD' },
          items: mediumItems,
        },
        mediumLegacyRules,
        mediumCandidateRules,
      ),
    100,
    500,
  ),
  runBench(
    'prorateLargestRemainder() — 50 SKUs',
    () => prorateLargestRemainder(prorationAmount, prorationTargets50),
    200,
    2000,
  ),
];

console.log('\npromo-stack-engine domain microbenchmarks');
console.log('=========================================');
console.table(
  results.map((r) => ({
    Scenario: r.name,
    Iterations: r.iterations,
    'ops/sec': Math.round(r.opsPerSec).toLocaleString('en-US'),
    'mean (ms)': Number(r.meanMs.toFixed(3)),
    'p50 (ms)': Number(r.p50Ms.toFixed(3)),
    'p95 (ms)': Number(r.p95Ms.toFixed(3)),
    'p99 (ms)': Number(r.p99Ms.toFixed(3)),
  })),
);
