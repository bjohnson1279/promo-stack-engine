import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { beforeAll, describe, expect, it } from 'vitest';
import { ROUTES } from '../../service/src/access.js';
import { PromoStack } from '../lib/promo-stack.js';

let template: Template;
beforeAll(() => {
  const app = new App();
  template = Template.fromStack(
    new PromoStack(app, 'Test', {
      stage: 'dev', storeId: 'main', alarmEmail: 'a@example.com', marketCurrencies: { US: 'USD', DE: 'EUR' },
      keepCheckoutDays: 180,
    }),
  );
});

const resources = (type: string): [string, any][] => Object.entries(template.findResources(type));
/** The DynamoDB actions of one function's role, by table. */
const access = (name: string) =>
  resources('AWS::IAM::Policy')
    .filter(([id]) => id.startsWith(`${name}Function`))
    .flatMap(([, { Properties }]) => Properties.PolicyDocument.Statement)
    .map(({ Action, Resource }: any) => {
      const resource = JSON.stringify(Resource);
      const table = resource.includes('/index/held-by-expiry') ? 'index' : resource.includes('Rules') ? 'rules' : 'usage';
      return `${table}: ${[Action].flat().map((action) => action.replace('dynamodb:', '')).sort().join(' ')}`;
    })
    .sort();

describe('API', () => {
  it('has a route for each one in the service, and no other, all behind a scope', () => {
    const routes = resources('AWS::ApiGatewayV2::Route').map(([, { Properties }]) => Properties);
    expect(routes.map(({ RouteKey }) => RouteKey.replace(/\{(\w+)\}/g, ':$1')).sort()).toEqual(Object.keys(ROUTES).sort());
    for (const { AuthorizationType, AuthorizationScopes, AuthorizerId } of routes) {
      expect(AuthorizationType).toBe('JWT');
      expect(AuthorizationScopes).toHaveLength(1);
      expect(AuthorizerId).toBeDefined();
    }
  });

  it.each([
    ['POST /v1/quotes', 'promo/quote', 'Checkout'],
    ['PUT /v1/checkouts/{checkoutId}/hold', 'promo/redeem', 'Checkout'],
    ['POST /v1/rules/{ruleId}/publish', 'promo/admin', 'Admin'],
  ])('sends %s with scope %s to the %s function', (RouteKey, scope, name) => {
    const [[, route]] = Object.entries(template.findResources('AWS::ApiGatewayV2::Route', { Properties: { RouteKey } })) as any;
    expect(route.Properties.AuthorizationScopes).toEqual([scope]);
    const integrationId = JSON.stringify(route.Properties.Target).match(/"Ref":"(\w+)"/)![1]!;
    const integration = template.toJSON()['Resources'][integrationId];
    expect(JSON.stringify(integration.Properties.IntegrationUri)).toContain(`${name}Function`);
  });
});

describe('permissions', () => {
  it('gives each function only the calls it makes', () => {
    expect(access('Checkout')).toEqual(['rules: GetItem Query', 'usage: GetItem PutItem UpdateItem']);
    expect(access('Admin')).toEqual(['rules: DeleteItem GetItem PutItem Query UpdateItem', 'usage: GetItem UpdateItem']);
    expect(access('Expiry')).toEqual(['index: Query', 'usage: GetItem PutItem UpdateItem']);
    expect(access('Upkeep')).toEqual(['rules: GetItem Scan', 'usage: DeleteItem GetItem Query Scan UpdateItem']);
  });
});

it('tells the admin function the currency of each market', () => {
  const settings = resources('AWS::Lambda::Function')
    .map(([id, { Properties }]) => [id.replace(/Function.*/, ''), Properties.Environment?.Variables?.MARKET_CURRENCIES])
    .filter(([, value]) => value !== undefined);
  expect(settings).toEqual([['Admin', '{"US":"USD","DE":"EUR"}']]);
});

describe('tables', () => {
  it('survive a mistake', () => {
    const tables = resources('AWS::DynamoDB::Table');
    expect(tables).toHaveLength(2);
    for (const [, table] of tables) {
      expect(table.DeletionPolicy).toBe('Retain');
      expect(table.Properties).toMatchObject({
        DeletionProtectionEnabled: true,
        BillingMode: 'PAY_PER_REQUEST',
        PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
      });
    }
  });

  it('have the index that expiry reads', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      GlobalSecondaryIndexes: [
        Match.objectLike({
          IndexName: 'held-by-expiry',
          KeySchema: [
            { AttributeName: 'heldBucket', KeyType: 'HASH' },
            { AttributeName: 'expiresAt', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'INCLUDE', NonKeyAttributes: ['storeId', 'checkoutId'] },
        }),
      ],
    });
  });
});

describe('sign-in', () => {
  it('is by invitation, with an authenticator app', () => {
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
      MfaConfiguration: 'ON',
      EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
      DeletionProtection: 'ACTIVE',
    });
    const groups = resources('AWS::Cognito::UserPoolGroup').map(([, { Properties }]) => Properties.GroupName);
    expect(groups.sort()).toEqual(['editor', 'publisher', 'viewer']);
  });

  it('gives servers and people different scopes', () => {
    const clients = resources('AWS::Cognito::UserPoolClient').map(([, { Properties }]) => ({
      flows: Properties.AllowedOAuthFlows,
      secret: Properties.GenerateSecret,
      scopes: (JSON.stringify(Properties.AllowedOAuthScopes).match(/\/(quote|redeem|admin)/g) ?? []).sort(),
    }));
    expect(clients).toHaveLength(2);
    expect(clients).toContainEqual({ flows: ['client_credentials'], secret: true, scopes: ['/quote', '/redeem'] });
    expect(clients).toContainEqual({ flows: ['code'], secret: false, scopes: ['/admin'] });
  });
});

it('runs upkeep every night, with the time to keep checkouts', () => {
  template.hasResourceProperties('AWS::Events::Rule', { ScheduleExpression: 'cron(0 9 * * ? *)' });
  template.hasResourceProperties('AWS::Lambda::Function', {
    Timeout: 900,
    Environment: { Variables: Match.objectLike({ KEEP_CHECKOUT_DAYS: '180' }) },
  });
});

it('runs expiry every minute, and sends every alarm somewhere', () => {
  template.hasResourceProperties('AWS::Events::Rule', { ScheduleExpression: 'rate(1 minute)' });
  template.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: 'a@example.com' });
  const alarms = resources('AWS::CloudWatch::Alarm');
  expect(alarms).toHaveLength(7);
  for (const [, { Properties }] of alarms) {
    expect(Properties.AlarmActions).toHaveLength(1);
  }
});
