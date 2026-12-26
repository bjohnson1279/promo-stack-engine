import { fileURLToPath } from 'node:url';
import {
  aws_apigatewayv2 as apigw,
  aws_apigatewayv2_authorizers as authorizers,
  aws_apigatewayv2_integrations as integrations,
  aws_cloudwatch as cloudwatch,
  aws_cloudwatch_actions as actions,
  aws_cognito as cognito,
  aws_dynamodb as dynamodb,
  aws_events as events,
  aws_events_targets as targets,
  aws_iam as iam,
  aws_lambda as lambda,
  aws_lambda_nodejs as nodejs,
  aws_logs as logs,
  aws_sns as sns,
  aws_sns_subscriptions as subscriptions,
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  type StackProps,
} from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import type { CurrencyCode } from 'promo-stack-engine';
import { GROUPS, ROUTES, scopeFor, SCOPES, type Client, type Permission } from '../../service/src/access.js';
import { HELD_INDEX } from '../../service/src/tables.js';

export type Stage = 'dev' | 'production';

export interface PromoStackProps extends StackProps {
  readonly stage: Stage;
  /** The store that this deployment's app clients belong to. */
  readonly storeId: string;
  /** Gets the alarms. Without it they show in CloudWatch only. */
  readonly alarmEmail?: string | undefined;
  /** The currency of each market, for the rule checks. A market that is not listed is not checked. */
  readonly marketCurrencies?: Readonly<Record<string, CurrencyCode>>;
  /** How long a checkout stays on record after it was confirmed, released, or ran out. */
  readonly keepCheckoutDays: number;
  /** Where sign-in may return to. The default suits a tool on the admin's own machine. */
  readonly adminCallbackUrls?: readonly string[];
}

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const KEY = {
  partitionKey: { name: 'PK', type: dynamodb.AttributeType.STRING },
  sortKey: { name: 'SK', type: dynamodb.AttributeType.STRING },
};

export class PromoStack extends Stack {
  constructor(scope: Construct, id: string, private readonly settings: PromoStackProps) {
    super(scope, id, settings);

    const tables = this.createTables();
    const auth = this.createSignIn();
    const environment = {
      RULES_TABLE: tables.rules.tableName,
      USAGE_TABLE: tables.usage.tableName,
      CLIENTS: this.toJsonString({
        [auth.checkoutClient.userPoolClientId]: { storeId: settings.storeId, kind: 'checkout' },
        [auth.adminClient.userPoolClientId]: { storeId: settings.storeId, kind: 'admin' },
      } satisfies Record<string, Client>),
    };

    const checkout = this.createFunction('Checkout', 'lambda-api.ts', environment);
    const admin = this.createFunction('Admin', 'lambda-api.ts', {
      ...environment,
      MARKET_CURRENCIES: JSON.stringify(settings.marketCurrencies ?? {}),
    });
    const { CLIENTS: _clients, ...tableNames } = environment;
    const expiry = this.createFunction('Expiry', 'lambda-expiry.ts', tableNames, Duration.seconds(50));

    const upkeep = this.createFunction(
      'Upkeep',
      'lambda-upkeep.ts',
      { ...tableNames, KEEP_CHECKOUT_DAYS: String(settings.keepCheckoutDays) },
      Duration.minutes(15),
    );

    // Only what each function calls. A transaction needs the permission of each write in it
    allow(checkout, tables.rules, ['GetItem', 'Query']);
    allow(checkout, tables.usage, ['GetItem', 'PutItem', 'UpdateItem']);
    allow(admin, tables.rules, ['GetItem', 'Query', 'PutItem', 'UpdateItem', 'DeleteItem']);
    allow(admin, tables.usage, ['GetItem', 'UpdateItem']);
    allow(expiry, tables.usage, ['GetItem', 'PutItem', 'UpdateItem']);
    allow(upkeep, tables.rules, ['GetItem', 'Scan']);
    allow(upkeep, tables.usage, ['GetItem', 'Query', 'Scan', 'UpdateItem', 'DeleteItem']);
    expiry.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:Query'],
        resources: [`${tables.usage.tableArn}/index/${HELD_INDEX}`],
      }),
    );

    new events.Rule(this, 'ExpirySchedule', {
      description: 'Gives back promo holds that ran out',
      schedule: events.Schedule.rate(Duration.minutes(1)),
      // The next run does the same work, so a failed one is not repeated
      targets: [new targets.LambdaFunction(expiry, { retryAttempts: 0 })],
    });

    new events.Rule(this, 'UpkeepSchedule', {
      description: 'Checks the promo counters and removes old checkouts',
      // Early morning in the US
      schedule: events.Schedule.cron({ minute: '0', hour: '9' }),
      targets: [new targets.LambdaFunction(upkeep, { retryAttempts: 0 })],
    });

    const api = this.createApi(auth, { checkout, admin });
    this.createAlarms(api, { checkout, expiry, upkeep }, tables.usage);

    new CfnOutput(this, 'ApiUrl', { value: api.apiEndpoint });
    new CfnOutput(this, 'TokenUrl', { value: `${auth.domain.baseUrl()}/oauth2/token` });
    new CfnOutput(this, 'SignInUrl', { value: `${auth.domain.baseUrl()}/oauth2/authorize` });
    new CfnOutput(this, 'UserPoolId', { value: auth.userPool.userPoolId });
    new CfnOutput(this, 'CheckoutClientId', { value: auth.checkoutClient.userPoolClientId });
    new CfnOutput(this, 'AdminClientId', { value: auth.adminClient.userPoolClientId });
  }

  private createTables() {
    const options = {
      ...KEY,
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
    };
    const rules = new dynamodb.Table(this, 'Rules', options);
    const usage = new dynamodb.Table(this, 'Usage', options);
    usage.addGlobalSecondaryIndex({
      indexName: HELD_INDEX,
      partitionKey: { name: 'heldBucket', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'expiresAt', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.INCLUDE,
      nonKeyAttributes: ['storeId', 'checkoutId'],
    });
    return { rules, usage };
  }

  private createSignIn() {
    const userPool = new cognito.UserPool(this, 'Users', {
      selfSignUpEnabled: false,
      signInAliases: { email: true },
      mfa: cognito.Mfa.REQUIRED,
      mfaSecondFactor: { otp: true, sms: false },
      passwordPolicy: { minLength: 14 },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      featurePlan: cognito.FeaturePlan.ESSENTIALS,
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    for (const groupName of Object.keys(GROUPS)) {
      new cognito.CfnUserPoolGroup(this, `Group-${groupName}`, { userPoolId: userPool.userPoolId, groupName });
    }

    const toScope = (name: string, scopeDescription: string) =>
      new cognito.ResourceServerScope({ scopeName: name.replace('promo/', ''), scopeDescription });
    const quote = toScope(SCOPES.quote, 'Price carts');
    const redeem = toScope(SCOPES.redeem, 'Hold, confirm, and release offers');
    const admin = toScope(SCOPES.admin, 'Work with rules, as far as the group of the user allows');
    const server = userPool.addResourceServer('Scopes', { identifier: 'promo', scopes: [quote, redeem, admin] });

    const domain = userPool.addDomain('SignIn', {
      // The prefix must be free in the whole region, so it includes the account
      cognitoDomain: { domainPrefix: `promo-${this.settings.stage}-${this.account}` },
    });
    const shared = { accessTokenValidity: Duration.hours(1), preventUserExistenceErrors: true };
    const checkoutClient = userPool.addClient('CheckoutClient', {
      ...shared,
      generateSecret: true,
      oAuth: {
        flows: { clientCredentials: true },
        scopes: [cognito.OAuthScope.resourceServer(server, quote), cognito.OAuthScope.resourceServer(server, redeem)],
      },
    });
    const adminClient = userPool.addClient('AdminClient', {
      ...shared,
      // It runs on people's machines, where a secret would not stay one. The code flow uses PKCE instead
      generateSecret: false,
      refreshTokenValidity: Duration.hours(12),
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.resourceServer(server, admin)],
        callbackUrls: [...(this.settings.adminCallbackUrls ?? ['http://localhost:8976/callback'])],
      },
    });
    return { userPool, domain, checkoutClient, adminClient };
  }

  private createFunction(
    name: string,
    file: string,
    environment: Record<string, string>,
    timeout = Duration.seconds(10),
  ): nodejs.NodejsFunction {
    return new nodejs.NodejsFunction(this, `${name}Function`, {
      entry: `${ROOT}service/src/${file}`,
      projectRoot: ROOT,
      depsLockFilePath: `${ROOT}package-lock.json`,
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 1024,
      timeout,
      environment: { ...environment, NODE_OPTIONS: '--enable-source-maps' },
      logGroup: new logs.LogGroup(this, `${name}Logs`, {
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
      bundling: {
        format: nodejs.OutputFormat.ESM,
        target: 'node24',
        minify: true,
        sourceMap: true,
        // The tested version of the AWS SDK, not whichever one Lambda has at the time
        externalModules: [],
        // Fastify is CommonJS and calls require(), which an ES module does not have
        banner: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
      },
    });
  }

  private createApi(
    { userPool, checkoutClient, adminClient }: ReturnType<PromoStack['createSignIn']>,
    functions: { checkout: lambda.IFunction; admin: lambda.IFunction },
  ): apigw.HttpApi {
    const api = new apigw.HttpApi(this, 'Api', {
      description: 'Promo service',
      createDefaultStage: false,
      defaultAuthorizer: new authorizers.HttpJwtAuthorizer('Tokens', userPool.userPoolProviderUrl, {
        jwtAudience: [checkoutClient.userPoolClientId, adminClient.userPoolClientId],
      }),
    });
    const toAdmin = new integrations.HttpLambdaIntegration('AdminIntegration', functions.admin);
    const toCheckout = new integrations.HttpLambdaIntegration('CheckoutIntegration', functions.checkout);
    for (const [route, permission] of Object.entries(ROUTES) as [string, Permission][]) {
      const [method, path] = route.split(' ') as [apigw.HttpMethod, string];
      const scope = scopeFor(permission);
      api.addRoutes({
        path: path.replace(/:(\w+)/g, '{$1}'),
        methods: [method],
        integration: scope === SCOPES.admin ? toAdmin : toCheckout,
        authorizationScopes: [scope],
      });
    }

    new apigw.HttpStage(this, 'ApiStage', {
      httpApi: api,
      stageName: '$default',
      autoDeploy: true,
      throttle: { rateLimit: 200, burstLimit: 400 },
      accessLogSettings: {
        destination: new apigw.LogGroupLogDestination(
          new logs.LogGroup(this, 'ApiLogs', {
            retention: logs.RetentionDays.ONE_MONTH,
            removalPolicy: RemovalPolicy.DESTROY,
          }),
        ),
      },
    });
    return api;
  }

  private createAlarms(
    api: apigw.HttpApi,
    { checkout, expiry, upkeep }: Record<'checkout' | 'expiry' | 'upkeep', lambda.IFunction>,
    usage: dynamodb.ITable,
  ): void {
    const topic = new sns.Topic(this, 'Alarms');
    if (this.settings.alarmEmail !== undefined) {
      topic.addSubscription(new subscriptions.EmailSubscription(this.settings.alarmEmail));
    }
    const period = Duration.minutes(5);
    const alarm = (name: string, options: cloudwatch.AlarmProps) =>
      new cloudwatch.Alarm(this, name, {
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        ...options,
      }).addAlarmAction(new actions.SnsAction(topic));

    alarm('ServerErrors', {
      alarmDescription: 'The API answers with 5xx errors',
      metric: api.metricServerError({ period, statistic: 'Sum' }),
      threshold: 5,
      evaluationPeriods: 1,
    });
    alarm('SlowCheckout', {
      alarmDescription: 'One in a hundred quotes, holds, or confirms takes over a second',
      metric: checkout.metricDuration({ period, statistic: 'p99' }),
      threshold: 1000,
      evaluationPeriods: 3,
    });
    alarm('ExpiryErrors', {
      alarmDescription: 'Holds that ran out are not all given back',
      metric: expiry.metricErrors({ period }),
      threshold: 3,
      evaluationPeriods: 1,
    });
    alarm('ExpiryStopped', {
      alarmDescription: 'The expiry job does not run, so uses stay locked',
      metric: expiry.metricInvocations({ period }),
      threshold: 1,
      evaluationPeriods: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    });
    alarm('UpkeepErrors', {
      alarmDescription: 'A usage counter differs from the checkouts, or the nightly upkeep failed. Its log says which',
      metric: upkeep.metricErrors({ period }),
      threshold: 1,
      evaluationPeriods: 1,
    });
    alarm('UpkeepStopped', {
      alarmDescription: 'The nightly upkeep does not run, so nothing checks the counters',
      metric: upkeep.metricInvocations({ period: Duration.days(1) }),
      threshold: 1,
      evaluationPeriods: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    });
    alarm('Conflicts', {
      alarmDescription: 'Many checkouts change the same offer at once, near what one counter can take',
      metric: new cloudwatch.Metric({
        namespace: 'AWS/DynamoDB',
        metricName: 'TransactionConflict',
        dimensionsMap: { TableName: usage.tableName },
        statistic: 'Sum',
        period,
      }),
      threshold: 500,
      evaluationPeriods: 1,
    });
  }
}

function allow(fn: lambda.Function, table: dynamodb.ITable, operations: string[]): void {
  fn.addToRolePolicy(
    new iam.PolicyStatement({
      actions: operations.map((operation) => `dynamodb:${operation}`),
      resources: [table.tableArn],
    }),
  );
}
