# AWS setup for the promo service

CDK code for the [promo service](../service/README.md). **Nothing is deployed from it yet, and CI never deploys.**

## What it creates

- **API Gateway** (HTTP API): one route for each entry in `ROUTES` in [`access.ts`](../service/src/access.ts), each behind a token check
- **Lambda** (Node.js 24, arm64): one function for checkout, one for admin, one that gives back expired holds every minute, and one for the [nightly upkeep](../service/README.md#nightly-upkeep). Each has its own role, with only the DynamoDB calls it makes. The checkout function cannot change rules
- **DynamoDB**: the rules and usage tables, with point-in-time recovery and deletion protection. They stay if the stack is deleted
- **Cognito**: people sign in by invitation with an authenticator app, in the groups `viewer`, `editor`, and `publisher`. The checkout backend has its own app client
- **CloudWatch**: logs kept for one month, and alarms for API errors, slow checkouts, conflicts, usage counts that differ from the checkouts, and scheduled jobs that fail or stop

There is no VPC and no secret in the code.

## Check it without AWS

From the repository root, with Node.js 24:

```bash
npm ci
npm run build                 # the engine
npm run typecheck -w infra
npm test -w infra
npm run synth -w infra        # writes the CloudFormation template to infra/cdk.out
```

None of these needs AWS credentials.

## Before the first deployment

These are still open:

1. **Account and region.** The stack goes to whichever account and region the AWS CLI is signed in to. Use separate accounts for dev and production.
2. **Deploys from GitHub.** There is no workflow for it. It needs an IAM role that trusts this repository through OIDC.
3. **Quotas.** The API allows 200 requests a second. A new AWS account may allow far fewer Lambda functions at once.

Then, signed in to the right account:

```bash
cd infra
npx cdk bootstrap                                      # once per account and region
npx cdk diff
npx cdk deploy -c stage=dev -c alarmEmail=<address>
```

Pass `alarmEmail` on every deploy, because leaving it out removes the subscription. `-c store=<id>` sets the store, which is `main` by default. Do not change it later, since every key in the tables starts with it.

`marketCurrencies` in [`cdk.json`](cdk.json) lists the currency of each market, for the rule checks. It holds only the US for now. To open a market, add it there, such as `"DE": "EUR"`, and deploy. It changes only what the checks warn about, never which carts are priced.

`keepCheckoutDays` in the same file sets how long finished checkouts are kept, 180 days by default. A removed checkout cannot be brought back except from a table backup.

After deploying, add people in the Cognito console and put each in one group. The checkout backend gets a token from `TokenUrl` with its client ID and secret. It should reuse that token for its full hour, because Cognito charges for each one.

## Not built yet

- An alarm for a budget under 10%
- A tool to correct a counter that the nightly check found to be wrong
- An admin UI. The admin app client returns to `http://localhost:8976/callback`, which suits a command-line tool
