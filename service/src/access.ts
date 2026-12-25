import type { Caller } from './rule-store.js';

/** One thing a caller may do. */
export type Permission = 'quote' | 'redeem' | 'rules:read' | 'rules:edit' | 'rules:publish';

/**
 * Every route under /v1 and what it takes to call it. The app refuses to start with a
 * route that is not listed, and the AWS setup creates its API routes from this list.
 */
export const ROUTES = {
  'GET /v1/rules': 'rules:read',
  'POST /v1/rules': 'rules:edit',
  'GET /v1/rules/:ruleId': 'rules:read',
  'GET /v1/rules/:ruleId/versions': 'rules:read',
  'PUT /v1/rules/:ruleId/draft': 'rules:edit',
  'POST /v1/rules/:ruleId/preview': 'rules:edit',
  'POST /v1/rules/:ruleId/publish': 'rules:publish',
  'POST /v1/rules/:ruleId/pause': 'rules:publish',
  'POST /v1/rules/:ruleId/resume': 'rules:publish',
  'GET /v1/rule-findings': 'rules:read',
  'POST /v1/quotes': 'quote',
  'PUT /v1/checkouts/:checkoutId/hold': 'redeem',
  'POST /v1/checkouts/:checkoutId/confirm': 'redeem',
  'POST /v1/checkouts/:checkoutId/release': 'redeem',
} as const satisfies Record<string, Permission>;

/** The OAuth scopes. People share one scope, and their group decides the rest. */
export const SCOPES = { quote: 'promo/quote', redeem: 'promo/redeem', admin: 'promo/admin' } as const;

export const scopeFor = (permission: Permission): string =>
  permission === 'quote' || permission === 'redeem' ? SCOPES[permission] : SCOPES.admin;

/** The groups of people, each with everything the one before it may do. */
export const GROUPS = {
  viewer: ['rules:read'],
  editor: ['rules:read', 'rules:edit'],
  publisher: ['rules:read', 'rules:edit', 'rules:publish'],
} as const satisfies Record<string, readonly Permission[]>;

export interface Identity extends Caller {
  readonly permissions: readonly Permission[];
}

/** An app client that may get tokens, and the one store its tokens are good for. */
export interface Client {
  readonly storeId: string;
  readonly kind: 'checkout' | 'admin';
}

const isGroup = (name: string): name is keyof typeof GROUPS => Object.hasOwn(GROUPS, name);

/** API Gateway may hand over a list claim as "[a b]", so any usual separator is taken. */
const toList = (claim: unknown): string[] =>
  (Array.isArray(claim) ? claim.map(String) : String(claim ?? '').split(/[\s,[\]"]+/)).filter((name) => name !== '');

/**
 * Turns the claims of a verified Cognito access token into a caller. It returns nothing
 * if the token is of the wrong type or from an unknown client. It does not check the
 * signature or expiry: API Gateway has done so before this runs.
 */
export function identifyClaims(
  claims: Readonly<Record<string, unknown>>,
  clients: Readonly<Record<string, Client>>,
): Identity | undefined {
  const clientId = String(claims['client_id'] ?? '');
  const client = Object.hasOwn(clients, clientId) ? clients[clientId] : undefined;
  const subject = claims['sub'];
  if (claims['token_use'] !== 'access' || client === undefined || typeof subject !== 'string' || subject === '') {
    return undefined;
  }
  const { storeId, kind } = client;
  const scopes = toList(claims['scope']);
  if (kind === 'checkout') {
    return {
      storeId,
      actor: `client:${clientId}`,
      permissions: (['quote', 'redeem'] as const).filter((permission) => scopes.includes(SCOPES[permission])),
    };
  }
  const groups = scopes.includes(SCOPES.admin) ? toList(claims['cognito:groups']).filter(isGroup) : [];
  return {
    storeId,
    // The ID, not the email address, because it is stored with every change
    actor: `user:${subject}`,
    permissions: [...new Set(groups.flatMap((group) => [...GROUPS[group]]))],
  };
}
