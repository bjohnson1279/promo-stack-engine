import { randomUUID } from 'node:crypto';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { describe, expect, it } from 'vitest';
import { GROUPS, identifyClaims, ROUTES, scopeFor, type Client, type Permission } from '../access.js';
import { buildApp } from '../app.js';
import { createLocalTables, keys } from '../tables.js';
import { cart, client, db, percentOff, startApp, tables, usd } from './helpers.js';

const clients: Record<string, Client> = {
  web: { storeId: 'main', kind: 'checkout' },
  tool: { storeId: 'main', kind: 'admin' },
};
const server = (extra: object = {}) => ({
  token_use: 'access', client_id: 'web', sub: 'web', scope: 'promo/quote promo/redeem', ...extra,
});
const person = (groups: unknown, extra: object = {}) => ({
  token_use: 'access', client_id: 'tool', sub: 'u-1', scope: 'openid promo/admin', 'cognito:groups': groups, ...extra,
});

describe('tokens', () => {
  it('identifies a server by its client, with the scopes it was given', () => {
    expect(identifyClaims(server(), clients)).toEqual({
      storeId: 'main', actor: 'client:web', permissions: ['quote', 'redeem'],
    });
    expect(identifyClaims(server({ scope: 'promo/quote' }), clients)?.permissions).toEqual(['quote']);
  });

  it.each<[unknown]>([['[viewer editor]'], ['[editor]'], [['editor']], ['viewer,editor']])(
    'reads the groups of a person from %j', (groups) => {
      expect(identifyClaims(person(groups), clients)).toEqual({
        storeId: 'main', actor: 'user:u-1', permissions: ['rules:read', 'rules:edit'],
      });
    },
  );

  it.each<[string, object]>([
    ['is in no group', person(undefined)],
    ['is in an unknown group', person('[admins constructor publishers]')],
    ['did not get the admin scope', person('[publisher]', { scope: 'openid' })],
  ])('allows nothing to a person who %s', (_label, claims) => {
    expect(identifyClaims({ ...claims }, clients)?.permissions).toEqual([]);
  });

  it('never lets a server work with rules, or a person redeem', () => {
    const forged = server({ scope: 'promo/quote promo/admin', 'cognito:groups': '[publisher]' });
    expect(identifyClaims(forged, clients)?.permissions).toEqual(['quote']);
    expect(identifyClaims(person('[viewer]', { scope: 'promo/admin promo/redeem' }), clients)?.permissions).toEqual([
      'rules:read',
    ]);
  });

  it.each<[string, object]>([
    ['an ID token', server({ token_use: 'id' })],
    ['an unknown client', server({ client_id: 'other' })],
    ['a client named like a built-in', server({ client_id: 'constructor' })],
    ['no subject', server({ sub: undefined })],
    ['no claims', {}],
  ])('refuses %s', (_label, claims) => {
    expect(identifyClaims({ ...claims }, clients)).toBeUndefined();
  });
});

describe('routes', () => {
  const all = Object.entries(ROUTES) as [string, Permission][];

  it.each(all)('%s takes %s and nothing less', async (route, needed) => {
    const [method, path] = route.split(' ') as ['GET' | 'POST' | 'PUT', string];
    const url = path.replace(/:\w+/, 'X');
    const statusWith = async (permissions: Permission[]) => {
      const { app } = await startApp({ permissions });
      return (await app.inject({ method, url, ...(method !== 'GET' ? { payload: {} } : {}) })).statusCode;
    };
    const others = [...new Set(Object.values(ROUTES))].filter((permission) => permission !== needed);
    expect(await statusWith(others)).toBe(403);
    expect(await statusWith([needed])).not.toBe(403);
  });

  it('applies the same rule to HEAD', async () => {
    const { app } = await startApp({ permissions: ['quote'] });
    expect((await app.inject({ method: 'HEAD', url: '/v1/rules' })).statusCode).toBe(403);
  });

  it('lets each group do its part of the work', async () => {
    const editor = await startApp({ permissions: GROUPS.editor });
    const publisher = await startApp({ permissions: GROUPS.publisher, storeId: editor.storeId });
    expect((await editor.post('rules', { rule: percentOff('TEN', '10') })).status).toBe(201);
    const refused = await editor.post('rules/TEN/publish', { revision: 1 });
    expect(refused).toMatchObject({ status: 403, body: { errors: [{ code: 'FORBIDDEN' }] } });
    expect((await publisher.post('rules/TEN/publish', { revision: 1 })).status).toBe(200);
  });

  it('maps permissions to scopes', () => {
    expect([scopeFor('quote'), scopeFor('redeem'), scopeFor('rules:read')]).toEqual([
      'promo/quote', 'promo/redeem', 'promo/admin',
    ]);
  });
});

describe('Lambda functions', () => {
  // As API Gateway sends it once the token has passed
  const event = (method: string, path: string, body?: object, claims?: object) => ({
    version: '2.0',
    routeKey: '$default',
    rawPath: path,
    rawQueryString: '',
    headers: { 'content-type': 'application/json', authorization: 'Bearer not-read-again' },
    requestContext: {
      http: { method, path, protocol: 'HTTP/1.1', sourceIp: '192.0.2.1', userAgent: 'test' },
      stage: '$default',
      ...(claims !== undefined ? { authorizer: { jwt: { claims, scopes: null } } } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    isBase64Encoded: false,
  });

  it('serve the API, the expiry job, and the upkeep job', async () => {
    // Tables of their own, because the jobs cover all stores and use the real time
    const suffix = randomUUID();
    const own = { rules: `test-lambda-rules-${suffix}`, usage: `test-lambda-usage-${suffix}` };
    await createLocalTables(client, own);
    const storeId = `store-${randomUUID()}`;
    Object.assign(process.env, {
      AWS_REGION: 'local', AWS_ACCESS_KEY_ID: 'local', AWS_SECRET_ACCESS_KEY: 'local', AWS_SESSION_TOKEN: '',
      DYNAMODB_ENDPOINT: process.env['DYNAMODB_ENDPOINT'] ?? 'http://127.0.0.1:8000',
      RULES_TABLE: own.rules, USAGE_TABLE: own.usage,
      CLIENTS: JSON.stringify({ web: { storeId, kind: 'checkout' }, tool: { storeId, kind: 'admin' } }),
      MARKET_CURRENCIES: JSON.stringify({ DE: 'EUR' }), KEEP_CHECKOUT_DAYS: '180',
    });
    const { handler } = await import('../lambda-api.js');
    const call = async (...args: Parameters<typeof event>) => {
      const { statusCode, body } = (await handler(event(...args) as never, {} as never)) as any;
      return { status: statusCode, body: JSON.parse(body) };
    };

    const rule = { rule: percentOff('TEN', '10'), limits: { totalUses: 1 } };
    const created = await call('POST', '/v1/rules', rule, person('[publisher]'));
    expect(created).toMatchObject({ status: 201, body: { updatedBy: 'user:u-1' } });
    expect((await call('POST', '/v1/rules/TEN/publish', { revision: 1 }, person('[publisher]'))).status).toBe(200);
    const mismatched = { rule: percentOff('DE', '10', { markets: ['DE'], minSubtotal: usd('5.00') }) };
    expect((await call('POST', '/v1/rules', mismatched, person('[editor]'))).body.warnings).toMatchObject([
      { code: 'CURRENCY_MISMATCH' },
    ]);

    expect((await call('POST', '/v1/quotes', cart(), server())).body.grandTotal).toEqual(usd('90.00'));
    const expected = { grandTotal: usd('90.00') };
    const held = await call('PUT', '/v1/checkouts/c1/hold', cart({ expected }), server());
    expect(held).toMatchObject({ status: 200, body: { status: 'HELD' } });
    expect((await call('GET', '/v1/rules', undefined, server())).status).toBe(403);
    expect((await call('POST', '/v1/quotes', cart(), server({ client_id: 'other' }))).status).toBe(401);
    expect((await call('POST', '/v1/quotes', cart())).status).toBe(401);

    const { handler: expire } = await import('../lambda-expiry.js');
    await expire();
    expect((await call('POST', '/v1/checkouts/c1/confirm', { revision: 1 }, server())).body.status).toBe('CONFIRMED');

    const { handler: keepUp } = await import('../lambda-upkeep.js');
    const context = { getRemainingTimeInMillis: () => 60_000 };
    await keepUp({}, context);
    // A use that no checkout took. The run fails, which sets off the alarm
    await db.send(
      new UpdateCommand({
        TableName: own.usage, Key: keys.ruleTotal(storeId, 'TEN'), UpdateExpression: 'ADD usesLeft :n',
        ExpressionAttributeValues: { ':n': -5 },
      }),
    );
    await expect(keepUp({}, context)).rejects.toThrow('1 counters differ');
  });
});

it('refuses to start with a route that nobody may call', async () => {
  const listed = ROUTES as Record<string, Permission>;
  const saved = listed['POST /v1/quotes']!;
  delete listed['POST /v1/quotes'];
  try {
    await expect(
      buildApp({ client, tables, identify: () => ({ storeId: 's', actor: 'a', permissions: [] }) }),
    ).rejects.toThrow('not in ROUTES');
  } finally {
    listed['POST /v1/quotes'] = saved;
  }
});
