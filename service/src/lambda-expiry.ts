/** The Lambda entry point that gives back holds that ran out. A schedule runs it every minute. */
import { buildServices } from './app.js';
import { connect } from './lambda-env.js';

const { checkouts } = buildServices(connect());

export async function handler(): Promise<void> {
  const { expired, skipped, failures } = await checkouts.expireHolds();
  console.log(JSON.stringify({ msg: 'Expired holds', expired, skipped, failed: failures.length }));
  for (const { storeId, checkoutId, error } of failures) {
    console.error(JSON.stringify({ msg: 'Could not expire a hold', storeId, checkoutId, error: String(error) }));
  }
  if (failures.length > 0) {
    // Counts as a failed run, which sets off the alarm. The next run tries these holds again
    throw new Error(`${failures.length} holds could not be expired`);
  }
}
