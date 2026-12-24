import { beforeEach, describe, expect, it } from 'vitest';
import { parseMarketCurrencies } from '../definition.js';
import { percentOff, startApp, usd, type Harness } from './helpers.js';

let h: Harness;
beforeEach(async () => {
  h = await startApp({ marketCurrencies: { US: 'USD', DE: 'EUR' } });
});

/** Runs before every other rule and blocks them all. */
const blocker = percentOff('ALL', '10', { priority: 1, stackable: false });
const summary = (findings: any[]) => findings.map(({ code, ruleId }) => `${code} ${ruleId}`);

describe('an inverted schedule', () => {
  const inverted = percentOff('TEN', '10', { startsAt: '2026-07-01T00:00:00Z', endsAt: '2026-07-01T00:00:00Z' });

  it('is refused in a new rule, and in an edit', async () => {
    const { status, body } = await h.post('rules', { rule: inverted });
    expect(status).toBe(422);
    expect(body.errors[0].code).toBe('INVALID_RULE');
    expect(body.detail).toContain('not before it ends');

    await h.post('rules', { rule: percentOff('TEN', '10') });
    expect((await h.put('rules/TEN/draft', { rule: inverted, revision: 1 })).status).toBe(422);
    expect((await h.get('rules/TEN')).body.revision).toBe(1);
  });
});

describe('warnings', () => {
  it('are empty for a sound rule', async () => {
    const { status, body } = await h.post('rules', { rule: percentOff('TEN', '10') });
    expect(status).toBe(201);
    expect(body.warnings).toEqual([]);
  });

  it('come with a new draft, an edit, and a publish, which all go through', async () => {
    await h.live(percentOff('OLD', '5', { code: 'SAVE' }));
    const created = await h.post('rules', { rule: percentOff('TEN', '10', { code: 'save' }) });
    expect(created.status).toBe(201);
    expect(created.body.warnings).toEqual([
      expect.objectContaining({ code: 'DUPLICATE_CODE', severity: 'WARNING', ruleId: 'TEN', relatedRuleIds: ['OLD'] }),
    ]);
    const edited = await h.put('rules/TEN/draft', { rule: percentOff('TEN', '20', { code: 'SAVE' }), revision: 1 });
    expect(summary(edited.body.warnings)).toEqual(['DUPLICATE_CODE TEN']);
    const published = await h.post('rules/TEN/publish', { revision: 2 });
    expect(published.body.status).toBe('LIVE');
    expect(summary(published.body.warnings)).toEqual(['DUPLICATE_CODE TEN']);
  });

  it('compare an edit with the other live rules, not with its own live version', async () => {
    await h.live(percentOff('TEN', '10', { code: 'SAVE' }));
    const { body } = await h.put('rules/TEN/draft', { rule: percentOff('TEN', '20', { code: 'SAVE' }), revision: 2 });
    expect(body.warnings).toEqual([]);
  });

  it('name the live rules that a new one would block', async () => {
    await h.live(percentOff('TEN', '10'));
    const { body } = await h.post('rules', { rule: blocker });
    expect(body.warnings).toMatchObject([{ code: 'SHADOWED_RULE', ruleId: 'TEN', relatedRuleIds: ['ALL'] }]);
  });

  it('leave out what does not involve the saved rule', async () => {
    await h.live(blocker);
    await h.live(percentOff('TEN', '10'));
    const { body } = await h.post('rules', { rule: percentOff('FIRST', '5', { priority: 0, markets: ['DE'], code: 'X', exclusivityGroup: 'G' }) });
    expect(body.warnings).toEqual([]);
    const other = await h.post('rules', { rule: percentOff('LAST', '5') });
    expect(summary(other.body.warnings)).toEqual(['SHADOWED_RULE LAST']);
  });

  it('do not count a rule with a limit as always in the way', async () => {
    await h.live(blocker, { totalUses: 100 });
    expect((await h.post('rules', { rule: percentOff('TEN', '10') })).body.warnings).toEqual([]);
  });

  it('do not count drafts, paused rules, or rules that have ended', async () => {
    await h.post('rules', { rule: blocker });
    await h.live(percentOff('PAUSED', '10', { code: 'SAVE' }));
    await h.post('rules/PAUSED/pause');
    await h.live(percentOff('ENDED', '10', { code: 'SAVE', endsAt: '2026-06-01T00:00:00Z' }));
    expect((await h.post('rules', { rule: percentOff('TEN', '10', { code: 'SAVE' }) })).body.warnings).toEqual([]);
  });

  it('use the currency of each market', async () => {
    const rule = percentOff('TEN', '10', { markets: ['US', 'DE'], minSubtotal: usd('50.00') });
    const { body } = await h.post('rules', { rule });
    expect(body.warnings).toMatchObject([{ code: 'CURRENCY_MISMATCH', message: expect.stringContaining('DE (EUR)') }]);
    const unconfigured = await startApp();
    expect((await unconfigured.post('rules', { rule })).body.warnings).toEqual([]);
  });
});

describe('GET /v1/rule-findings', () => {
  it('checks all live rules of the store, and no drafts', async () => {
    expect((await h.get('rule-findings')).body).toEqual({ findings: [] });
    await h.live(percentOff('A', '10', { code: 'SAVE' }));
    await h.live(percentOff('B', '10', { code: 'SAVE', markets: ['DE'], minSubtotal: usd('5.00') }));
    await h.live(percentOff('C', '10', { code: 'SAVE' }));
    await h.post('rules', { rule: blocker });
    const { status, body } = await h.get('rule-findings');
    expect(status).toBe(200);
    expect(summary(body.findings)).toEqual(['CURRENCY_MISMATCH B', 'DUPLICATE_CODE C']);
    expect((await (await startApp()).get('rule-findings')).body.findings).toEqual([]);
  });

  it('is open to viewers', async () => {
    const viewer = await startApp({ storeId: h.storeId, permissions: ['rules:read'] });
    expect((await viewer.get('rule-findings')).status).toBe(200);
  });
});

describe('the market currency setting', () => {
  it('is optional', () => {
    expect(parseMarketCurrencies(undefined)).toEqual({});
    expect(parseMarketCurrencies('')).toEqual({});
    expect(parseMarketCurrencies('{"US":"USD","DE":"EUR"}')).toEqual({ US: 'USD', DE: 'EUR' });
  });

  it.each(['US=USD', '{"US":"usd"}', '["USD"]'])('refuses %s', (value) => {
    expect(() => parseMarketCurrencies(value)).toThrow('market currencies');
  });
});
