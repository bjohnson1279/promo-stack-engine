import { randomUUID } from 'node:crypto';
import { QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildServices } from '../app.js';
import { HOLD_MINUTES } from '../checkout.js';
import { keys } from '../tables.js';
import { cart, client, db, NOW, percentOff, startApp, usd, type Harness } from './helpers.js';

// Tables of its own, because this job covers all stores and removes their checkouts
const suffix = randomUUID();
const tables = { rules: `test-upkeep-rules-${suffix}`, usage: `test-upkeep-usage-${suffix}` };
const KEEP_DAYS = 180;

let h: Harness;
let now: Date;
beforeEach(async () => {
  now = new Date(NOW);
  h = await startApp({ tables, now: () => now });
});

const wait = (minutes: number) => {
  now = new Date(now.getTime() + minutes * 60_000);
};
const days = (count: number) => count * 24 * 60;
const services = () => buildServices({ client, tables, now: () => now });
const by = (id: string) => ({ customer: { id } });
const tryHold = (id: string, amount: string, extra: object = by('ann')) =>
  h.put(`checkouts/${id}/hold`, cart({ expected: { grandTotal: usd(amount) }, ...extra }));
const hold = async (...args: Parameters<typeof tryHold>) => {
  const { status, body } = await tryHold(...args);
  expect(status, JSON.stringify(body)).toBe(200);
};
const confirm = (id: string, revision = 1) => h.post(`checkouts/${id}/confirm`, { revision });
const release = (id: string, revision = 1) => h.post(`checkouts/${id}/release`, { revision });
const ALL_LIMITS = { usesPerCustomer: 4, totalUses: 10, budget: { USD: 10_000 } };

/** What the check says about this store. The other tests have left theirs behind. */
const check = async () => {
  const { differences, removable } = await services().upkeep.check(KEEP_DAYS);
  const own = <T extends { storeId: string }>(all: readonly T[]) => all.filter(({ storeId }) => storeId === h.storeId);
  return { differences: own(differences), removable: own(removable) };
};
const clean = async () => {
  const { removable } = await check();
  return services().upkeep.remove(removable);
};
const add = (Key: Record<string, string>, name: string, amount: number) =>
  db.send(
    new UpdateCommand({
      TableName: tables.usage, Key, UpdateExpression: `ADD ${name} :n`, ExpressionAttributeValues: { ':n': amount },
    }),
  );
const rowsOf = async (id: string) =>
  (
    await db.send(
      new QueryCommand({
        TableName: tables.usage, KeyConditionExpression: 'PK = :pk',
        ExpressionAttributeValues: { ':pk': keys.checkout(h.storeId, id).PK },
      }),
    )
  ).Items!.length;

describe('counter check', () => {
  it('finds nothing wrong after every kind of change', async () => {
    await h.live(percentOff('TEN', '10'), ALL_LIMITS);
    await Promise.all(['a', 'b', 'c', 'd'].map((id) => hold(id, '90.00', by(id < 'c' ? 'ann' : 'bob'))));
    await confirm('a');
    await release('b');
    wait(5);
    await hold('c', '180.00', { items: [{ sku: 'A', quantity: 2, unitPrice: usd('100.00') }], ...by('bob') });
    await hold('c', '90.00');
    wait(HOLD_MINUTES);
    await services().checkouts.expireHolds();
    const { revision } = (await h.get('rules/TEN')).body;
    const saved = await h.put('rules/TEN/draft', {
      rule: percentOff('TEN', '10'), revision, limits: { totalUses: 50, budget: { USD: 500, EUR: 700 } },
    });
    await h.post('rules/TEN/publish', { revision: saved.body.revision });
    wait(5);
    expect((await check()).differences).toEqual([]);
  });

  it('finds a wrong use, budget, and customer count', async () => {
    await h.live(percentOff('TEN', '10'), ALL_LIMITS);
    await hold('a', '90.00');
    await confirm('a');
    wait(5);
    await add(keys.ruleTotal(h.storeId, 'TEN'), 'usesLeft', -1);
    await add(keys.ruleTotal(h.storeId, 'TEN'), 'budgetLeft_USD', 1);
    await add(keys.customerUse(h.storeId, 'ann', 'TEN'), 'used', 1);
    const rule = { storeId: h.storeId, ruleId: 'TEN' };
    const { differences } = await check();
    expect(differences).toHaveLength(3);
    expect(differences).toEqual(
      expect.arrayContaining([
        { ...rule, counter: 'uses', counted: 2, recorded: { min: 1, max: 1 } },
        { ...rule, counter: 'budget USD', counted: 999, recorded: { min: 1000, max: 1000 } },
        { ...rule, customerId: 'ann', counter: 'uses', counted: 2, recorded: { min: 1, max: 1 } },
      ]),
    );
  });

  it('allows for a checkout that has just changed, but for no more than that', async () => {
    await h.live(percentOff('TEN', '10'), { totalUses: 10 });
    await hold('old', '90.00');
    await confirm('old');
    wait(5);
    await hold('new', '90.00');
    expect((await check()).differences).toEqual([]);
    // As if the change had come right after the counter was read
    await add(keys.ruleTotal(h.storeId, 'TEN'), 'usesLeft', 1);
    expect((await check()).differences).toEqual([]);
    await add(keys.ruleTotal(h.storeId, 'TEN'), 'usesLeft', 1);
    expect((await check()).differences).toMatchObject([{ counted: 0, recorded: { min: 1, max: 2 } }]);
  });

  it('finds a counter without checkouts, and a checkout without a counter', async () => {
    await h.live(percentOff('TEN', '10'), { totalUses: 10 });
    await h.take('TEN', { uses: 2 });
    expect((await check()).differences).toMatchObject([{ counted: 2, recorded: { min: 0, max: 0 } }]);
    await h.take('TEN', { uses: -2 });
    await hold('a', '90.00');
    wait(5);
    await db.send(
      new UpdateCommand({
        TableName: tables.rules, Key: keys.ruleHead(h.storeId, 'TEN'), UpdateExpression: 'REMOVE counted',
      }),
    );
    expect((await check()).differences).toMatchObject([{ counted: 0, recorded: { min: 1, max: 1 } }]);
  });
});

describe('removal', () => {
  it('takes finished checkouts once they are old enough, and the counts still add up', async () => {
    await h.live(percentOff('TEN', '10'), ALL_LIMITS);
    for (const id of ['confirmed', 'released', 'expired']) {
      await hold(id, '90.00');
    }
    await confirm('confirmed');
    await release('released');
    wait(HOLD_MINUTES);
    await services().checkouts.expireHolds();
    const left = async () => (await h.get('rules/TEN')).body.left;
    const before = await left();

    wait(days(KEEP_DAYS) - HOLD_MINUTES);
    expect((await check()).removable).toEqual([]);
    wait(HOLD_MINUTES + 1);
    await hold('recent', '90.00');
    wait(5);
    expect(await clean()).toEqual({ removed: 3, left: 0, failures: [] });

    expect(await Promise.all(['confirmed', 'released', 'expired', 'recent'].map(rowsOf))).toEqual([0, 0, 0, 2]);
    expect(await check()).toEqual({ differences: [], removable: [] });
    expect(await left()).toEqual({ usesLeft: before.usesLeft - 1, budgetLeft: { USD: before.budgetLeft.USD - 1000 } });
    expect((await release('confirmed')).status).toBe(404);
  });

  it('keeps a customer to their limit after their checkout is gone', async () => {
    await h.live(percentOff('TEN', '10'), { usesPerCustomer: 1 });
    await hold('a', '90.00');
    await confirm('a');
    wait(days(KEEP_DAYS) + 1);
    await clean();
    expect((await tryHold('b', '90.00')).status).toBe(409);
    await hold('b', '100.00');
  });

  it('removes a checkout with more history than one transaction can hold', async () => {
    await h.live(percentOff('TEN', '10'), ALL_LIMITS);
    for (let i = 1; i <= 105; i += 1) {
      await hold('long', '90.00', { codes: [`TRY-${i}`], ...by('ann') });
    }
    await confirm('long', 105);
    wait(days(KEEP_DAYS) + 1);
    expect(await clean()).toMatchObject({ removed: 1, failures: [] });
    expect(await rowsOf('long')).toBe(0);
    expect((await check()).differences).toEqual([]);
  });

  it('leaves a checkout that came back into use, and one that is held', async () => {
    await h.live(percentOff('TEN', '10'), ALL_LIMITS);
    await hold('back', '90.00');
    await release('back');
    await hold('held', '90.00');
    wait(days(KEEP_DAYS) + 1);
    const { removable } = await check();
    expect(removable).toMatchObject([{ checkoutId: 'back' }]);
    await hold('back', '90.00');
    expect(await services().upkeep.remove(removable)).toEqual({ removed: 0, left: 0, failures: [] });
    expect((await confirm('back', 3)).body.status).toBe('CONFIRMED');
    wait(5);
    expect((await check()).differences).toEqual([]);
  });

  it('gives back or removes when both happen at once, never both', async () => {
    await h.live(percentOff('TEN', '10'), { totalUses: 40 });
    const ids = Array.from({ length: 20 }, (_, i) => `c${i}`);
    await Promise.all(ids.map((id) => hold(id, '90.00')));
    await Promise.all(ids.map((id) => confirm(id)));
    wait(days(KEEP_DAYS) + 1);
    const { removable } = await check();
    expect(removable).toHaveLength(20);
    const [{ removed, failures }, ...released] = await Promise.all([
      services().upkeep.remove(removable), ...ids.map((id) => release(id)),
    ]);
    expect(failures).toEqual([]);
    expect(released.filter(({ status }) => status === 200)).toHaveLength(20 - removed);
    wait(5);
    expect((await check()).differences).toEqual([]);
    expect((await h.get('rules/TEN')).body.left.usesLeft).toBe(40 - removed);
  });

  it('removes nothing from a store whose counts differ', async () => {
    await h.live(percentOff('TEN', '10'), { totalUses: 10 });
    await hold('a', '90.00');
    await confirm('a');
    wait(days(KEEP_DAYS) + 1);
    await h.take('TEN', { uses: 1 });
    expect(await check()).toMatchObject({ differences: [{ counter: 'uses' }], removable: [] });
  });

  it('stops when time is up, and says how many are left', async () => {
    await hold('a', '100.00');
    await release('a');
    wait(days(KEEP_DAYS) + 1);
    const { removable } = await check();
    expect(await services().upkeep.remove(removable, () => false)).toEqual({ removed: 0, left: 1, failures: [] });
  });
});
