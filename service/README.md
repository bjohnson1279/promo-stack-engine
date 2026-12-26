# Promo service

Stores promo rules, publishes them, prices carts with [`promo-stack-engine`](../README.md), and enforces usage limits and budgets at checkout.

**Not deployed.** The [AWS setup](../infra/README.md) exists as code only.

## Run it locally

You need Node.js 24 and Docker. From the repository root:

```bash
npm ci
npm run build                                       # the engine, which the service imports
docker compose --profile service up -d dynamodb     # local DynamoDB on port 8000
npm test -w service
npm run dev -w service                              # http://127.0.0.1:3001
```

The dev server treats every request as one fixed user who may do everything. It listens on 127.0.0.1 only and refuses any database that is not on this machine. The local database is in memory, so stopping its container clears it.

## Endpoints

| Call | Does |
| --- | --- |
| `GET /v1/rules` | Lists the rules |
| `POST /v1/rules` | Creates a rule as a draft |
| `GET /v1/rules/{id}` | Shows the latest and the published version, and what is left of the limits |
| `GET /v1/rules/{id}/versions` | Lists every version, newest first, with who published it and when. Up to 50 at a time: for more, send `?before=` with the `nextBefore` of the answer |
| `PUT /v1/rules/{id}/draft` | Saves a new version. A live rule keeps its published version |
| `POST /v1/rules/{id}/preview` | Runs the engine's `diff()` on a cart: the live rules against the live rules with the latest version, or with `version`. Ignores limits |
| `POST /v1/rules/{id}/publish` | Puts the latest version live, or an older one if you send its `version` |
| `POST /v1/rules/{id}/pause` | Takes a rule off |
| `POST /v1/rules/{id}/resume` | Puts a paused rule live again as it was, without edits saved since |
| `GET /v1/rule-findings` | [Checks](#rule-checks) all live rules against each other |
| `POST /v1/quotes` | Prices a cart and counts nothing |
| `PUT /v1/checkouts/{id}/hold` | Takes the uses and budget a cart needs, for 15 minutes |
| `POST /v1/checkouts/{id}/confirm` | Keeps them for good |
| `POST /v1/checkouts/{id}/release` | Gives them back |

Errors are RFC 7807 problems, the same as the engine's.

### Who may call what

In AWS, every call needs an access token from Cognito. API Gateway checks its signature, expiry, and scope, and the service then checks the caller again.

| Caller | Token | May |
| --- | --- | --- |
| Checkout backend | Client credentials, scope `promo/quote` | Quote |
| Checkout backend | Client credentials, scope `promo/redeem` | Hold, confirm, and release |
| Viewer | Sign-in, scope `promo/admin` | Read rules and what is left of their limits |
| Editor | The same | Also create, edit, and preview rules |
| Publisher | The same | Also publish, pause, and resume |

- An editor can write limits into a draft. They take effect only when a publisher publishes it.
- The token's app client decides the store. A store in the request is never read.
- 401 `UNAUTHENTICATED` means the token is of the wrong kind, and 403 `FORBIDDEN` means the caller lacks the right for this call. API Gateway answers 401 or 403 itself, without a problem body, when the token fails its check.

### Rules and limits

```json
{
  "rule": {
    "id": "WELCOME10",
    "code": "WELCOME10",
    "name": "Welcome offer, 10% off",
    "priority": 10,
    "stackable": true,
    "effect": { "type": "PERCENT_OFF_ORDER", "percent": "10" }
  },
  "limits": { "usesPerCustomer": 1, "totalUses": 5000, "budget": { "USD": 2500000 } }
}
```

- `rule` is the engine's rule format. An unknown field is an error at any depth, because the engine would ignore a misspelled condition or cap.
- `limits` and each limit in it are optional. Budgets are in whole cents, so this one is $25,000.00.
- A rule with a budget does not apply to a cart in a currency that has none.
- A budget is charged for the discount and the stated `value` of a gift. A gift rule with a budget must set `value`.
- `PUT`, `publish`, and `resume` take the `revision` you last read, and answer 409 if the rule has changed since. `pause` does not, so stopping an offer never fails over someone else's edit.
- Publishing a changed limit adds the difference to what is left. Pausing and resuming does not refill it, and neither does going back to an older version.
- A limit that is removed and later added goes on from its old count. It does not start full again.

### Undoing a change

To go back to an older version, find it with `GET /v1/rules/{id}/versions`, preview it, then publish it:

```json
{ "revision": 7, "version": 3 }
```

- Its limits come back with it. What was used still counts.
- The newer version is not deleted. It stays the latest, so publishing without a `version` would put it live again. To build on the older version instead, save it as a new draft.
- To take an offer off right away, pause it first. An older version of a paused rule can be published too.

### Rule checks

The engine's [rule set check](../README.md#checking-a-rule-set) runs on every create, edit, publish, and resume.

- A rule whose `startsAt` is not before its `endsAt` is refused with 422 `INVALID_RULE`.
- The other findings are in `warnings` in the answer, and the change goes through. They compare the rule with the live rules, and list only what involves this rule.
- A rule with limits never counts as always in the way, because it can run out.
- The currency of a budget is not checked.

`MARKET_CURRENCIES` lists the currency of each market. The dev server and the [AWS setup](../infra/README.md#before-the-first-deployment) default to the US only, `{"US":"USD"}`. To add a market later, add it to the list, such as `{"US":"USD","DE":"EUR"}`. No code changes.

### Quotes

Send the cart as you would to the engine, without `rules` or `asOf`. The service uses its live rules and its own clock. `customer.id` is your internal ID, and counts uses per customer. A SKU on several lines needs a [`lineId`](../README.md#cart-lines) on each.

```json
{
  "market": "US",
  "currency": "USD",
  "shippingCost": { "amount": "0.00", "currency": "USD" },
  "items": [{ "sku": "SKU-A", "quantity": 1, "unitPrice": { "amount": "100.00", "currency": "USD" } }],
  "codes": ["WELCOME10"],
  "customer": { "id": "cust_123" }
}
```

The answer is the engine's result without `auditTrail`, plus `unavailable`. That lists each rule the cart would have earned if a limit had not stopped it:

| Reason | Meaning |
| --- | --- |
| `CUSTOMER_REQUIRED` | The offer is limited per customer and the cart has no `customer.id` |
| `CUSTOMER_LIMIT_REACHED` | This customer has used it up |
| `USAGE_LIMIT_REACHED` | Nobody can use it any more |
| `BUDGET_EXHAUSTED` | The discount is larger than what is left of the budget |
| `CURRENCY_NOT_BUDGETED` | The budget has no amount in the cart's currency |

Without that rule, the cart is priced again, so an offer that it had blocked can apply. `rejectedPromos` leaves out coupons whose code was not entered, and offers for another market or time.

### Checkouts

You choose the checkout ID. Use one per order.

1. **Hold** before you authorize the payment. Send the quote's cart, plus `expected`: the total and gifts the shopper agreed to.
2. **Authorize** the payment.
3. **Confirm**, and capture the payment only if that succeeds.
4. **Release** if the payment is declined or the order is cancelled, before or after confirming. Do not release for a partial refund.

```json
{
  "market": "US",
  "currency": "USD",
  "shippingCost": { "amount": "0.00", "currency": "USD" },
  "items": [{ "sku": "SKU-A", "quantity": 1, "unitPrice": { "amount": "100.00", "currency": "USD" } }],
  "codes": ["WELCOME10"],
  "customer": { "id": "cust_123" },
  "expected": { "grandTotal": { "amount": "90.00", "currency": "USD" }, "earnedGifts": [] }
}
```

The answer has `status`, `expiresAt`, the `quote`, and a `revision`. Send that back to confirm or release: `{ "revision": 1 }`.

- Every call is safe to repeat. The same hold request returns the same hold, and a second confirm or release changes nothing.
- Holding a changed cart replaces the hold and takes only the difference. Its `revision` changes too, so a late confirm for the old cart fails.
- To quote a cart whose checkout already has a hold, send `checkoutId` with the quote. Otherwise its own hold counts against it.
- A held price stands, even if the rule is paused or changed before you confirm.
- A hold that runs out gives its uses back. Confirming after that takes them again, but only at the same total and gifts.
- A cart can have up to 300 lines in a hold.

| Error | Meaning |
| --- | --- |
| 409 `PRICE_CHANGED` | The cart no longer comes to `expected`. The new price is in `quote`, and a used up offer is in `quote.unavailable`. Show it, then hold again |
| 409 `HOLD_EXPIRED` | The hold ran out and the cart now costs something else. The new price is in `quote` |
| 409 `HOLD_CHANGED` | The `revision` is from an older hold |
| 409 `CHECKOUT_CONFIRMED`, `CHECKOUT_RELEASED` | The checkout is already past that step |
| 404 `CHECKOUT_NOT_FOUND` | There is no hold for this ID |
| 503 `BUSY` | Too many checkouts are changing the same offer. Send the same request again |

## How it fits together

- `definition.ts`: what a stored rule may contain
- `rule-store.ts`: drafts, versions, publishing, and the cache of live rules
- `usage-store.ts`: the counters
- `quote.ts`: pricing within the limits, with no database code
- `checkout.ts`: hold, confirm, release, and expiry
- `access.ts`: who may call each route, and how a token becomes a caller
- `app.ts`: the HTTP routes. `identify` works out who is calling, and has no default
- `upkeep.ts`: the nightly counter check, and removal of old checkouts
- `lambda-api.ts`, `lambda-expiry.ts`, `lambda-upkeep.ts`: the entry points of the Lambda functions
- `tables.ts`: table names and keys. Every key starts with the store, so stores never see each other's data

Publishing writes the rule, its counters, and a version marker in one DynamoDB transaction. Each quote reads the marker and reloads the rules only when it has moved, so a publish or pause reaches the next quote.

A checkout, its counters, and a history row change in one transaction too, and the write that takes a use checks that there is one left. Two checkouts can never both take the last use.

`expireHolds()` gives back the holds that ran out, across all stores. The dev server runs it every minute, and so does a schedule in AWS.

### Nightly upkeep

In AWS, a job runs every night at 09:00 UTC, across all stores. The dev server does not run it.

1. **It checks the counters.** What each limit, budget, and customer count says was taken must match the history of the checkouts. Checkouts go on meanwhile. One that changed within a minute of the reading makes the expected value a range, and a customer count that changed that recently waits for the next night.
2. **It removes old checkouts.** A confirmed, released, or expired checkout goes 180 days after its last change, with its history. What it took moves to a running total, so counts and limits stay right.

- A difference is logged with the rule and both numbers, and fails the run, which sets off an alarm. The job never changes a counter to fix it. It also keeps that store's old checkouts until the counts match again, because they are the evidence.
- Confirming or releasing a removed checkout answers 404 `CHECKOUT_NOT_FOUND`, so an order cancelled after that does not give its use back.
- A removed checkout ID counts as new. Never use the ID of an old order again.
- `keepCheckoutDays` in [`cdk.json`](../infra/cdk.json) sets the 180 days.
