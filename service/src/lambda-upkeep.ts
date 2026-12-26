/** The Lambda entry point that checks the counters and removes old checkouts. A schedule runs it every night. */
import type { Context } from 'aws-lambda';
import { buildServices } from './app.js';
import { connect, requireEnv } from './lambda-env.js';

const keepDays = Number(requireEnv('KEEP_CHECKOUT_DAYS'));
if (!Number.isInteger(keepDays) || keepDays < 1) {
  throw new Error('KEEP_CHECKOUT_DAYS must be a whole number of days, at least 1');
}
const { upkeep } = buildServices(connect());

/** Kept free to finish the removals that are under way, and to report. */
const RESERVE_MS = 30_000;

export async function handler(_event: unknown, context: Pick<Context, 'getRemainingTimeInMillis'>): Promise<void> {
  const { checkouts, differences, removable } = await upkeep.check(keepDays);
  for (const difference of differences) {
    console.error(JSON.stringify({ msg: 'A counter differs from the checkouts', ...difference }));
  }
  const { removed, left, failures } = await upkeep.remove(
    removable,
    () => context.getRemainingTimeInMillis() > RESERVE_MS,
  );
  console.log(
    JSON.stringify({
      msg: 'Upkeep done', checkouts, differences: differences.length, removed, left, failed: failures.length,
    }),
  );
  for (const { error, ...checkout } of failures) {
    console.error(JSON.stringify({ msg: 'Could not remove a checkout', ...checkout, error: String(error) }));
  }
  if (differences.length > 0 || failures.length > 0) {
    // Counts as a failed run, which sets off the alarm
    throw new Error(`${differences.length} counters differ, and ${failures.length} checkouts could not be removed`);
  }
}
