import { Decimal } from 'decimal.js';

export interface ProrationTarget {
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
 *   3. Remainder-penny ties are broken deterministically by SKU ascending (code-unit order).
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
    allocations.set(target.sku, new Decimal(0));
  }

  const totalCents = totalDiscount
    .mul(100)
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP);

  if (totalCents.lte(0)) {
    return allocations;
  }

  const totalWeight = targets.reduce(
    (sum, item) => sum.plus(item.weight.gt(0) ? item.weight : 0),
    new Decimal(0),
  );

  if (totalWeight.lte(0)) {
    return allocations;
  }

  interface QuotaEntry {
    readonly sku: string;
    floorCents: Decimal;
    readonly remainder: Decimal;
  }

  const entries: QuotaEntry[] = targets.map((target) => {
    const effectiveWeight = target.weight.gt(0) ? target.weight : new Decimal(0);
    const exactCents = totalCents.mul(effectiveWeight).div(totalWeight);
    const floorCents = exactCents.floor();
    const remainder = exactCents.minus(floorCents);
    return {
      sku: target.sku,
      floorCents,
      remainder,
    };
  });

  const allocatedFloorCents = entries.reduce(
    (sum, entry) => sum.plus(entry.floorCents),
    new Decimal(0),
  );
  let remainingCents = totalCents.minus(allocatedFloorCents).toNumber();

  // Sort by largest remainder descending, then deterministic SKU ascending tie-breaker
  const sortedForRemainder = [...entries].sort((a, b) => {
    const remCmp = b.remainder.comparedTo(a.remainder);
    if (remCmp !== 0) {
      return remCmp;
    }
    return compareAscii(a.sku, b.sku);
  });

  for (let i = 0; i < sortedForRemainder.length && remainingCents > 0; i += 1) {
    const entry = sortedForRemainder[i];
    if (entry !== undefined) {
      entry.floorCents = entry.floorCents.plus(1);
      remainingCents -= 1;
    }
  }

  for (const entry of entries) {
    allocations.set(entry.sku, entry.floorCents.div(100));
  }

  return allocations;
}
