# Promo service

Stores promo rules, publishes them, and prices carts with [`promo-stack-engine`](../README.md) within usage limits and budgets.

**Not ready to deploy.** Quotes check limits, but nothing takes a use yet, and callers are not authenticated. Holding uses at checkout, sign-in, and the AWS setup are later steps.

## Run it locally

You need Node.js 24 and Docker. From the repository root:

```bash
npm ci
npm run build                                       # the engine, which the service imports
docker compose --profile service up -d dynamodb     # local DynamoDB on port 8000
npm test -w service
npm run dev -w service                              # http://127.0.0.1:3001
```

The dev server treats every request as one fixed user. It listens on 127.0.0.1 only and refuses any database that is not on this machine. The local database is in memory, so stopping its container clears it.

## Endpoints

| Call | Does |
| --- | --- |
| `GET /v1/rules` | Lists the rules |
| `POST /v1/rules` | Creates a rule as a draft |
| `GET /v1/rules/{id}` | Shows the latest and the published version, and what is left of the limits |
| `PUT /v1/rules/{id}/draft` | Saves a new version. A live rule keeps its published version |
| `POST /v1/rules/{id}/preview` | Runs the engine's `diff()` on a cart: the live rules against the live rules with the latest version. Ignores limits |
| `POST /v1/rules/{id}/publish` | Puts the latest version live, or a paused rule live again |
| `POST /v1/rules/{id}/pause` | Takes a rule off |
| `POST /v1/quotes` | Prices a cart and counts nothing |

Errors are RFC 7807 problems, the same as the engine's.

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
- `PUT` and `publish` take the `revision` you last read, and answer 409 if the rule has changed since. `pause` does not, so stopping an offer never fails over someone else's edit.
- Publishing a changed limit adds the difference to what is left. Pausing and publishing again does not refill it.
- A limit that is removed and later added starts full again.

### Quotes

Send the cart as you would to the engine, without `rules` or `asOf`. The service uses its live rules and its own clock. `customer.id` is your internal ID, and counts uses per customer.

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

## How it fits together

- `definition.ts`: what a stored rule may contain
- `rule-store.ts`: drafts, versions, publishing, and the cache of live rules
- `usage-store.ts`: the counters
- `quote.ts`: pricing within the limits, with no database code
- `app.ts`: the HTTP routes. `identify` works out who is calling, and has no default
- `tables.ts`: table names and keys. Every key starts with the store, so stores never see each other's data

Publishing writes the rule, its counters, and a version marker in one DynamoDB transaction. Each quote reads the marker and reloads the rules only when it has moved, so a publish or pause reaches the next quote.
