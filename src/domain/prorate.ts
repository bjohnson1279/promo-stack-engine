import { Decimal } from 'decimal.js';

export interface ProrationTarget {
  /** The key of this target's share. Defaults to the SKU. */
  readonly lineId?: string;
  readonly sku: string;
  readonly weight: Decimal;
}

function compareAscii(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Allocates `totalDiscount` across `targets` using the Largest Remainder (Hamilton)
 * method in integer cents, guaranteeing that:
 *   1. Every allocation is quantized to 2 decimal places (exact pennies).
 *   2. The sum of all allocations equals `totalDiscount` (rounded to 2 decimals) exactly.
 *   3. Remainder-penny ties are broken deterministically by SKU, then line ID, ascending (code-unit order).
 */
export function prorateLargestRemainder(
  totalDiscount: Decimal,
  targets: readonly ProrationTarget[],
): Map<string, Decimal> {
  const allocations = new Map<string, Decimal>();
  if (targets.length === 0) {
    return allocations;
  }

  for (const target of targets) {
    allocations.set(target.lineId ?? target.sku, new Decimal(0));
  }

  const totalCents = totalDiscount
    .mul(100)
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP);

  if (totalCents.lte(0)) {
    return allocations;
  }

  // Whole numbers keep the shares exact. A rounded division could make equal remainders look different
  const weights = targets.map(({ weight }) => (weight.gt(0) ? weight : new Decimal(0)));
  const scale = new Decimal(10).pow(Math.max(...weights.map((weight) => weight.decimalPlaces())));
  const units = weights.map((weight) => BigInt(weight.mul(scale).toFixed(0)));
  const totalUnits = units.reduce((sum, unit) => sum + unit, 0n);
  if (totalUnits === 0n) {
    return allocations;
  }

  const total = BigInt(totalCents.toFixed(0));
  const entries = targets.map(({ sku, lineId = sku }, i) => {
    const product = total * units[i]!;
    return { sku, lineId, cents: product / totalUnits, remainder: product % totalUnits };
  });
  const remainingCents = Number(total - entries.reduce((sum, { cents }) => sum + cents, 0n));

  // Largest remainder first, then SKU and line ID ascending. There are always fewer pennies left than entries
  const byRemainder = [...entries].sort((a, b) =>
    a.remainder === b.remainder ? compareAscii(a.sku, b.sku) || compareAscii(a.lineId, b.lineId) : a.remainder > b.remainder ? -1 : 1,
  );
  for (const entry of byRemainder.slice(0, remainingCents)) {
    entry.cents += 1n;
  }

  for (const { lineId, cents } of entries) {
    allocations.set(lineId, new Decimal(cents.toString()).div(100));
  }

  return allocations;
}
