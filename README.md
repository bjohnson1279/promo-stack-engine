# promo-stack-engine

A stateless, zero-I/O promotional stacking and rule-evaluation engine in TypeScript (Node.js 24 ESM) with deterministic `calculate()`, shadow-validation `diff()`, and a Fastify REST API wrapper with OpenAPI 3.1 docs and RFC 7807 Problem Details error responses.

## Architecture

```mermaid
flowchart LR
  Client["HTTP Client / Shadow Caller"]
  API["Fastify + Zod API Layer\n(src/api/)\n• Schema validation\n• OpenAPI 3.1 (/docs)\n• RFC 7807 errors"]
  Core["Zero-I/O Domain Core\n(src/domain/)\n1. Market & schedule filter\n2. Priority/ID sort\n3. Mutual exclusion\n4. Largest-remainder proration\n5. Zero-floor clamp & audit"]
  Output["Deterministic Output\n• SHA-256 evaluationId\n• Exact penny line totals\n• Rejected promos & auditTrail"]

  Client -->|JSON Request| API
  API -->|Validated Input| Core
  Core -->|PromoEvaluationResult / PromoDiffResult| API
  API -->|200 JSON / 4xx problem+json| Client
  Core -.-> Output
```

### Zero-I/O Domain Boundary (`src/domain/`)
Only `decimal.js`, `node:crypto` (`createHash`), and internal domain modules are permitted inside `src/domain/`. No HTTP, database, filesystem (`fs`), environment reads, or wall-clock (`Date.now()`) calls exist in domain logic — evaluation time is passed explicitly via `asOf`.

- **`src/domain/types.ts`** — Core domain types (`CurrencyCode`, `Money`, `CartItem`, `PromoEffect`, `BundleItem`, `SpendTier`, `QuantityTier`, `EarnedGift`, `GiftDelta`, `ItemSelector`, `CustomerDetails`, `CustomerConditions`, `ExclusivityGroup`, `PromoRule`, `PromoSelection`, `RejectedPromo`, `RuleDiscount`, `AuditEntry`, `PromoEvaluationResult`, `PromoDiffResult`, `RuleCheckInput`, `RuleFinding`, `DomainValidationError`).
- **`src/domain/prorate.ts`** — `prorateLargestRemainder()` implementing the Largest Remainder (Hamilton) method in integer cents with deterministic ASCII SKU (then line ID) ascending tie-breaking.
- **`src/domain/rule-check.ts`** — `checkRules(input)`, which [looks for mistakes](#checking-a-rule-set) in a rule set.
- **`src/domain/engine.ts`** — `calculate(input)` and `diff(baseInput, legacyRules, candidateRules)` using SHA-256 canonical hashing (`evaluationId`), explicit `asOf` ISO timestamps, and a 5-stage deterministic pipeline:
  1. `MARKET_FILTER` — Market, active window (`asOf`), coupon code, [customer](#customer-conditions), currency, and `minSubtotal` checks. A rule with a `code` applies only when the input's `codes` includes it (case-insensitive).
  2. `PRIORITY_SORT` — Deterministic priority ascending, tie-broken by `rule.id` ascending.
  3. `MUTUAL_EXCLUSION` — `exclusivityGroup` and `stackable: false` conflict enforcement, by priority or by [best deal](#choosing-between-conflicting-rules). Runs together with stage 4, one rule at a time, so a rule that gives no discount or gift never blocks a later one.
  4. `PRORATION_APPLY` — Exact penny proration and effect application (`PERCENT_OFF_ORDER`, `FIXED_OFF_ORDER`, `PERCENT_OFF_SKU`, `FIXED_OFF_SKU`, `BUNDLE`, `BUNDLE_ANY`, `BOGO`, `BOGO_ANY`, `TIERED_SPEND`, `TIERED_QUANTITY`, `FREE_SHIPPING`, `FIXED_OFF_SHIPPING`, `PERCENT_OFF_SHIPPING`, `FREE_GIFT`). Each cart unit can take part in only one BOGO or bundle, priced net of any earlier discounts.
  5. `ZERO_FLOOR_CLAMP` — Non-negative line/shipping floor enforcement and final audit summary.

### Cart lines
Most carts need only a `sku` per item. To put one SKU on several lines, such as a paid tote and a free one, or two engravings, give each line its own `lineId`:

```json
[
  { "lineId": "1", "sku": "TOTE", "quantity": 1, "unitPrice": { "amount": "25.00", "currency": "USD" } },
  { "lineId": "2", "sku": "TOTE", "quantity": 1, "unitPrice": { "amount": "0.00", "currency": "USD" } }
]
```

- `lineId` is optional and defaults to the SKU. It must be unique in the cart, or the request is a validation error (422).
- Every entry in `lineItems` and `lineItemDeltas` has a `lineId`. Match results to your cart by it, not by the SKU. `skuAllocations` in the audit trail adds up the lines of a SKU.
- Rules never name lines. Quantity tiers, bundles, and BOGOs count all targeted lines of a SKU together.
- When those lines have different prices, a BOGO discounts the cheapest units. A bundle takes the dearest first, and stops before a set that would cost more than its items.
- A line at 0.00 never counts toward an offer on the paid lines of its SKU.

### Targeting and excluding items
Any rule can set `appliesTo` and `excludes`. Each lists `skus`, `categories`, and/or `tags`, and matches an item that has any of the listed values (exact, case-sensitive). `excludes` always wins.

```json
{
  "id": "SHOES-20",
  "name": "20% off shoes, except clearance",
  "priority": 10,
  "stackable": true,
  "appliesTo": { "categories": ["shoes"] },
  "excludes": { "tags": ["clearance"] },
  "effect": { "type": "PERCENT_OFF_ORDER", "percent": "20" }
}
```

- Order discounts are calculated from, and spread over, the targeted items only.
- `PERCENT_OFF_SKU`, `FIXED_OFF_SKU`, `BUNDLE`, and `BOGO` still name their SKUs, and those SKUs must also be targeted. A BOGO needs both its buy and get items, and a bundle needs every item.
- Shipping discounts apply to the whole shipping cost when the cart holds at least one targeted item. A gift is earned the same way.
- `minSubtotal` is still checked against the whole cart.
- A rule that targets nothing in the cart is rejected with `NO_ELIGIBLE_ITEMS`. A selector with no values is a validation error.

### Customer conditions
A rule can set `customerConditions` to limit who gets it. This one gives gold and platinum members 15% off:

```json
{
  "id": "GOLD-15",
  "name": "15% off for gold members and up",
  "priority": 10,
  "stackable": true,
  "customerConditions": { "loyaltyTiers": ["gold", "platinum"] },
  "effect": { "type": "PERCENT_OFF_ORDER", "percent": "15" }
}
```

The engine looks nothing up, so the caller sends what it knows about the customer next to the cart, on both `evaluate` and `diff`:

```json
{ "customer": { "isFirstOrder": false, "segments": ["vip"], "loyaltyTier": "gold" } }
```

| Condition on the rule | Met when |
| --- | --- |
| `firstOrderOnly: true` | `isFirstOrder` is `true` |
| `segments` | The customer is in any one of the listed segments |
| `loyaltyTiers` | `loyaltyTier` is any one of the listed tiers |

- A rule with several conditions needs all of them, such as a first order *and* the `vip` segment.
- A detail that the caller leaves out does not meet its condition, so a guest checkout with no `customer` gets no customer-only offers.
- Matching is exact and case-sensitive. Tiers have no order, so "gold and up" lists each tier.
- A customer who does not qualify gets `CUSTOMER_NOT_ELIGIBLE`, and the rule never blocks another one.
- The engine trusts these details, so set them on your server and not from the shopper's browser. Fields other than these three are refused, which keeps names and emails out.

### Fixed amount off an item
`FIXED_OFF_SKU` takes an amount off every unit of the listed SKUs, so $5.00 off three units is $15.00:

```json
{
  "type": "FIXED_OFF_SKU",
  "targetSkus": ["SKU-A"],
  "amount": { "amount": "5.00", "currency": "USD" }
}
```

- An optional `maxDiscount` caps the whole discount across all units and SKUs. Set it to the same value as `amount` for "$5 off once".
- A unit never goes below zero, and the excess does not move to another unit or SKU. A unit that a BOGO made free earns nothing more.
- The full amount comes off the price after any earlier discounts, so priority order matters: 10% off and then $5.00 off a $10.00 item is $4.00, and the reverse is $4.50.

### Bundles
`BUNDLE` sells a set of specific items for one price. This one sells three items together for $40.00:

```json
{
  "type": "BUNDLE",
  "items": [
    { "sku": "SKU-A", "quantity": 1 },
    { "sku": "SKU-B", "quantity": 1 },
    { "sku": "SKU-C", "quantity": 1 }
  ],
  "price": { "amount": "40.00", "currency": "USD" }
}
```

- The price applies to every complete set in the cart. Units left over keep their normal price.
- One SKU with a quantity of 3 gives "3 for $25". For any three from a category, use [`BUNDLE_ANY`](#any-three-for-40).
- The saving is spread over the bundled items by value, to the exact penny.
- Each unit can be in only one bundle or BOGO. The rule that runs first gets the units.
- Percentage discounts stack in either order: a $40.00 bundle with 10% off is $36.00. A bundle never raises a price.
- A cart without a complete set is rejected with `NO_ELIGIBLE_ITEMS`.

### Any three for $40
`BUNDLE_ANY` sells any `quantity` of the items the rule targets for one price. This one is "any 3 shirts for $40, max 2 per order":

```json
{
  "id": "SHIRTS-3-FOR-40",
  "name": "Any 3 shirts for $40",
  "priority": 10,
  "stackable": true,
  "appliesTo": { "categories": ["shirts"] },
  "effect": { "type": "BUNDLE_ANY", "quantity": 3, "price": { "amount": "40.00", "currency": "USD" }, "maxPerOrder": 2 }
}
```

- The dearest units go in first, by list price. Of shirts at $20, $18, $15, and $12, the first three sell for $40.00 and the last stays at $12.00.
- It stops before a bundle that would cost more than its items, so the offer never raises a price. If that leaves no bundle, it is rejected with `ZERO_DISCOUNT`.
- `maxPerOrder` caps the bundles in one cart. Omit it for no limit.
- Without `appliesTo`, it covers the whole cart. Items listed at 0.00, such as gifts, do not count.
- Everything else works as for `BUNDLE`: leftover units, spreading the saving, one offer per unit, stacking, and a cart with too few items.

### Buy any, get one free
`BOGO` names one buy SKU and one get SKU. `BOGO_ANY` counts every item the rule targets together, so it covers a whole category. This one is "buy any 2 shoes, get 1 free, max 2 per order":

```json
{
  "id": "SHOES-B2G1",
  "name": "Buy any 2 shoes, get 1 free",
  "priority": 10,
  "stackable": true,
  "appliesTo": { "categories": ["shoes"] },
  "effect": { "type": "BOGO_ANY", "buyQuantity": 2, "getQuantity": 1, "maxPerOrder": 2 }
}
```

- The free units are the cheapest in the whole targeted set, not the cheapest of each three. Six shoes give two free units: the two cheapest of the six.
- "Cheapest" means the lowest list price, so the choice does not depend on which other discounts ran first. The free unit then comes off at its current price, net of those discounts. Use `excludes` to keep clearance items out.
- `maxPerOrder` caps how many times either type applies in one order. With a `getQuantity` of 2 and a `maxPerOrder` of 1, two units are free. Omit it for no limit. Check the spelling on `BOGO`: `evaluate` ignores a field it does not know there, and answers 400 for one on `BOGO_ANY`. The promo service refuses both.
- `discountPercent` makes it a partial discount, such as "50" for half off.
- The shopper must have the free unit in the cart: three shoes for "buy 2, get 1". A smaller cart is rejected with `NO_ELIGIBLE_ITEMS`.
- Each unit can be in only one bundle or BOGO. `BOGO_ANY` uses the cheapest units as its bought ones too, which leaves the dearest for later offers.
- Items listed at 0.00, such as gifts, do not count as bought units in either type. Without `appliesTo`, `BOGO_ANY` covers the whole cart.

### Tiered discounts
A shopper gets the highest tier reached, and it covers every targeted item or unit, not just those past the threshold. List tiers in ascending order.

`TIERED_SPEND` gives a larger percentage off as the shopper spends more:

```json
{
  "type": "TIERED_SPEND",
  "tiers": [
    { "minSubtotal": { "amount": "50.00", "currency": "USD" }, "percent": "10" },
    { "minSubtotal": { "amount": "100.00", "currency": "USD" }, "percent": "20" }
  ]
}
```

`TIERED_QUANTITY` gives price breaks by quantity. Each tier sets either a `unitPrice` or a `percent`:

```json
{
  "type": "TIERED_QUANTITY",
  "tiers": [
    { "minQuantity": 10, "unitPrice": { "amount": "8.00", "currency": "USD" } },
    { "minQuantity": 50, "unitPrice": { "amount": "6.50", "currency": "USD" } }
  ]
}
```

- The spend tier depends on the rule's targeted items at their original prices, so an earlier discount never drops the shopper to a lower tier. The percentage then comes off what is left to pay.
- Quantity is counted per SKU. Units of different SKUs do not add up to reach a tier.
- A `unitPrice` tier stacks like the matching percentage off: $8.00 on a $10.00 item, combined with 10% off, is $7.20 in either order. It never raises a price.
- A rule whose first tier is not reached is rejected with `TIER_NOT_REACHED`.

### Shipping discounts
`FREE_SHIPPING` removes the whole shipping cost. `FIXED_OFF_SHIPPING` and `PERCENT_OFF_SHIPPING` remove part of it. These are "$5 off shipping" and "half off shipping, up to $10":

```json
{ "type": "FIXED_OFF_SHIPPING", "amount": { "amount": "5.00", "currency": "USD" } }
```

```json
{
  "type": "PERCENT_OFF_SHIPPING",
  "percent": "50",
  "maxDiscount": { "amount": "10.00", "currency": "USD" }
}
```

- Shipping never goes below zero, and the excess does not move to the items: $5.00 off $3.50 shipping saves $3.50.
- Shipping discounts stack, and each comes off what is left to pay, so priority order matters. On $10.00 shipping, $5.00 off and then 50% off leaves $2.50, and the reverse leaves nothing. Put the rules in one `exclusivityGroup` to allow only one.
- `maxDiscount` is optional.
- When shipping is already 0.00, the rule is rejected with `ZERO_DISCOUNT` and does not block another one.

### Free gifts
`FREE_GIFT` earns an item. This one is "spend $75, get a free tote":

```json
{
  "id": "TOTE-75",
  "name": "Free tote over $75",
  "priority": 10,
  "stackable": true,
  "minSubtotal": { "amount": "75.00", "currency": "USD" },
  "effect": {
    "type": "FREE_GIFT",
    "sku": "TOTE",
    "quantity": 1,
    "value": { "amount": "25.00", "currency": "USD" }
  }
}
```

The engine has no catalog or stock data, so it returns the gift, and your cart adds it:

```json
{ "earnedGifts": [{ "ruleId": "TOTE-75", "sku": "TOTE", "quantity": 1 }] }
```

- A gift changes no totals, discounts, or line items. Check stock before you add it.
- Evaluate the cart again after each change, and remove the gift when `earnedGifts` no longer lists it.
- Leave the gift out of `items` when you do, or send it at 0.00, on [its own line](#cart-lines) if the cart also has a paid one. At its normal price it would count toward the spend.
- `minSubtotal` counts the whole cart before discounts, so a coupon never takes the gift away. Spend on one category cannot be the threshold.
- `appliesTo` makes it "buy a bag, get a tote". The cart needs one targeted item with a price above 0.00, or the rule is rejected with `NO_ELIGIBLE_ITEMS`.
- A rule gives its gift once per order, and several rules can each give one. For a better gift at a higher spend, put the rules in one `exclusivityGroup`, with the higher spend first in priority.
- `value` is optional and is what one unit is worth. Only `BEST_DEAL` uses it, to weigh the gift against a discount. Without it, a gift never wins over a discount there.
- `diff` lists gifts whose quantity changed in `giftDeltas`, and any change makes `isMatch` false.

### Discount per rule
`ruleDiscounts` lists what each applied rule gave the shopper, in the order the rules applied. Use it to charge a promo budget or report on a campaign:

```json
{
  "ruleDiscounts": [
    { "ruleId": "SHOES-20", "discount": { "amount": "12.00", "currency": "USD" } },
    {
      "ruleId": "TOTE-75",
      "discount": { "amount": "0.00", "currency": "USD" },
      "giftValue": { "amount": "25.00", "currency": "USD" }
    }
  ]
}
```

- `discount` is the money the rule took off items or shipping. The amounts add up to `totalDiscount` exactly.
- `giftValue` is the gift's stated `value` times its quantity. It is not part of any total, and it is left out when the rule states no `value`.
- Rejected rules are not listed.

### Validating stored rules
The package exports `PromoRuleSchema`, the Zod schema the API uses for a rule, so a service that stores rules can check them the same way. It also exports `PromoEvaluationInputSchema`, `CustomerDetailsSchema`, and `registerErrorHandlers`. `calculate()` still makes some checks of its own, such as tier order.

### Checking a rule set
`checkRules()` and `POST /v1/promotions/check` look for likely mistakes in a set of rules, without a cart:

```json
{
  "rules": [],
  "marketCurrencies": { "US": "USD", "DE": "EUR" },
  "asOf": "2026-06-15T12:00:00.000Z"
}
```

| Finding | Severity | Means |
| --- | --- | --- |
| `INVERTED_SCHEDULE` | `ERROR` | `startsAt` is not before `endsAt` |
| `DUPLICATE_CODE` | `WARNING` | Two rules that can be active in the same market, time, and currency have the same coupon code |
| `SHADOWED_RULE` | `WARNING` | An earlier rule always applies first and blocks this one |
| `CURRENCY_MISMATCH` | `WARNING` | The rule's amounts are not in the currency of a market it targets, or are in more than one currency |

Each finding has a `ruleId`, the `relatedRuleIds`, and a `message`. The answer is a 200 whatever it finds. A rule that `evaluate` would refuse is an error here too.

- `marketCurrencies` is optional. Only the markets listed in it are compared with a rule's `markets`. A rule for every market is reported when none of the listed markets uses its currency.
- `asOf` is optional. Rules that ended before it are not compared with others.
- `limitedRuleIds` is optional. It lists rules that can run out, which never count as always in the way.
- A rule is blocked by an earlier one that does not stack or shares its `exclusivityGroup`. A rule that does not stack is also blocked by any earlier one that applies.
- `SHADOWED_RULE` is reported only when it is certain, so finding nothing does not prove that every rule can be reached. Bundles, BOGOs, and tiers never count as always applying. It assumes `PRIORITY` selection, because `BEST_DEAL` can still choose the later rule.
- One request can check up to 1000 rules.

`evaluate` and `diff` do not run these checks, and still accept such rules.

### Choosing between conflicting rules
The optional `selection` input decides which rules win when they cannot all apply. It works on both `evaluate` and `diff`, where it covers both rule sets.

- `PRIORITY` (default): the first rule in priority order wins, even if a later one saves more.
- `BEST_DEAL`: the combination with the largest total discount wins, counting items, shipping, and the stated `value` of [gifts](#free-gifts). It respects `exclusivityGroup`, `stackable: false`, and the limit of one BOGO or bundle per unit.

With `BEST_DEAL`, the chosen rules still apply in priority order, and a tie keeps the `PRIORITY` outcome. When the choice differs from priority order, the audit trail has a `SELECT` entry with both savings. Losing rules are rejected with `EXCLUSIVITY_CONFLICT` and the `conflictingRuleId` that beat them.

Combinations multiply across groups: five groups of three competing rules make 243. Rules that give this cart no discount or gift are not counted. `BEST_DEAL` compares every combination up to 256, and up to 1,000 for carts of 10 lines or fewer. Beyond that, it tries only the likeliest ones and improves them step by step:

- The shopper always gets a price, and never a worse one than with `PRIORITY`. It can miss the very best deal.
- The same input always gives the same answer.
- The audit trail has a `LIMIT` entry, so you can tell when this happens. Use fewer overlapping offers, or put them in one `exclusivityGroup`, to avoid it.

### Fastify REST API (`src/api/`)
- `GET /health` — Service health probe.
- `GET /docs` & `GET /docs/json` — Swagger UI and OpenAPI 3.1.0 specification generated directly from Zod schemas.
- `POST /v1/promotions/evaluate` — Deterministic promotional stacking evaluation.
- `POST /v1/promotions/diff` — Shadow-validation comparison of legacy vs. candidate rule sets.
- `POST /v1/promotions/check` — [Rule set check](#checking-a-rule-set) for likely mistakes, without a cart.
- All 4xx/5xx responses return RFC 7807 `application/problem+json` payloads.

### Promo service (`service/`)
The engine takes its rules with every request and remembers nothing. The [promo service](service/README.md) stores rules, publishes them, prices carts, and enforces usage limits and budgets at checkout. It is a separate package in this repository, and the engine never imports from it. Its [AWS setup](infra/README.md) is CDK code in `infra/`, and is not deployed.

## Sample Payloads

### Evaluate Request (`POST /v1/promotions/evaluate`)

```json
{
  "market": "US",
  "currency": "USD",
  "asOf": "2026-06-15T12:00:00.000Z",
  "shippingCost": { "amount": "10.00", "currency": "USD" },
  "items": [
    { "sku": "SKU-A", "quantity": 1, "unitPrice": { "amount": "10.00", "currency": "USD" } },
    { "sku": "SKU-B", "quantity": 1, "unitPrice": { "amount": "10.00", "currency": "USD" } },
    { "sku": "SKU-C", "quantity": 1, "unitPrice": { "amount": "10.00", "currency": "USD" } }
  ],
  "rules": [
    {
      "id": "FIXED-10",
      "name": "$10 off order",
      "priority": 10,
      "stackable": true,
      "effect": {
        "type": "FIXED_OFF_ORDER",
        "amount": { "amount": "10.00", "currency": "USD" }
      }
    }
  ]
}
```

### Evaluate Response (`200 OK`)

```json
{
  "evaluationId": "8f3c...a91d",
  "market": "US",
  "currency": "USD",
  "asOf": "2026-06-15T12:00:00.000Z",
  "originalSubtotal": { "amount": "30.00", "currency": "USD" },
  "totalItemDiscount": { "amount": "10.00", "currency": "USD" },
  "shippingCost": { "amount": "10.00", "currency": "USD" },
  "shippingDiscount": { "amount": "0.00", "currency": "USD" },
  "totalDiscount": { "amount": "10.00", "currency": "USD" },
  "finalSubtotal": { "amount": "20.00", "currency": "USD" },
  "finalShipping": { "amount": "10.00", "currency": "USD" },
  "grandTotal": { "amount": "30.00", "currency": "USD" },
  "lineItems": [
    {
      "lineId": "SKU-A",
      "sku": "SKU-A",
      "quantity": 1,
      "originalSubtotal": { "amount": "10.00", "currency": "USD" },
      "totalDiscount": { "amount": "3.34", "currency": "USD" },
      "finalSubtotal": { "amount": "6.66", "currency": "USD" },
      "appliedRuleIds": ["FIXED-10"]
    },
    {
      "lineId": "SKU-B",
      "sku": "SKU-B",
      "quantity": 1,
      "originalSubtotal": { "amount": "10.00", "currency": "USD" },
      "totalDiscount": { "amount": "3.33", "currency": "USD" },
      "finalSubtotal": { "amount": "6.67", "currency": "USD" },
      "appliedRuleIds": ["FIXED-10"]
    },
    {
      "lineId": "SKU-C",
      "sku": "SKU-C",
      "quantity": 1,
      "originalSubtotal": { "amount": "10.00", "currency": "USD" },
      "totalDiscount": { "amount": "3.33", "currency": "USD" },
      "finalSubtotal": { "amount": "6.67", "currency": "USD" },
      "appliedRuleIds": ["FIXED-10"]
    }
  ],
  "ruleDiscounts": [
    { "ruleId": "FIXED-10", "discount": { "amount": "10.00", "currency": "USD" } }
  ],
  "earnedGifts": [],
  "appliedRuleIds": ["FIXED-10"],
  "rejectedPromos": [],
  "auditTrail": [
    {
      "stage": "PRORATION_APPLY",
      "ruleId": "FIXED-10",
      "action": "APPLY",
      "detail": "Applied fixed 10.00 USD off order",
      "discountAmount": { "amount": "10.00", "currency": "USD" }
    }
  ]
}
```

### RFC 7807 Error Response (`422 Unprocessable Entity`, `application/problem+json`)

```json
{
  "type": "https://promo-stack-engine.dev/problems/domain-validation-error",
  "title": "Unprocessable Entity",
  "status": 422,
  "detail": "Cart item \"SKU-A\" currency (EUR) must match cart currency (USD)",
  "instance": "/v1/promotions/evaluate",
  "errors": [
    {
      "field": "domain",
      "message": "Cart item \"SKU-A\" currency (EUR) must match cart currency (USD)",
      "code": "DOMAIN_VALIDATION_ERROR"
    }
  ]
}
```

## Deployment Targets

A single zero-I/O core (`src/domain/`) powers four deployment and usage targets:

1. **Importable TypeScript/ESM Library (zero HTTP dependencies)**
   ```ts
   import { calculate, diff, prorateLargestRemainder } from 'promo-stack-engine';
   import { PromoEvaluationInputSchema } from 'promo-stack-engine/schemas';
   // Optional Fastify factory:
   import { buildApp } from 'promo-stack-engine/api';
   ```
2. **Standalone Node.js Server (`src/server.ts`)**
   ```bash
   npm run build
   HOST=0.0.0.0 PORT=3000 npm start
   ```
   Set `ENABLE_DOCS=false` to disable `/docs` and OpenAPI registration in hardened environments.
3. **Docker Container (`Dockerfile`)**
   ```bash
   docker build -t promo-stack-engine .
   docker run -p 3000:3000 promo-stack-engine
   ```
4. **AWS Lambda (`src/lambda.ts`)**
   Point your Lambda function handler at `dist/lambda.handler` (uses `@fastify/aws-lambda` with `enableDocs: false` and caches the initialized Fastify proxy across warm invocations).

## Quick Start

### Local Development

```bash
npm install
npm run typecheck
npm test
npm run bench
npm run build
npm start
```

Server defaults to `HOST=0.0.0.0` and `PORT=3000`. OpenAPI UI is available at `http://localhost:3000/docs`.

## Property-Based Invariants & Benchmarks

### Mathematical Invariants (`src/domain/__tests__/invariants.property.test.ts`)
Verified across hundreds of randomized carts, promo rules, item selectors, coupon codes, and permutations using `fast-check`:
- **Exact Penny Conservation (`prorateLargestRemainder` & `calculate`):** Line-item subtotals, discounts, shipping, and `grandTotal` reconcile to the exact cent with zero rounding drift.
- **Zero-Floor Non-Negativity:** No line item, shipping total, or `grandTotal` ever drops below `0.00`.
- **Strict Input-Order Invariance:** Permuting `items`, `rules`, `tags`, and `codes` yields an identical SHA-256 `evaluationId`, `grandTotal`, line-item breakdown, `appliedRuleIds`, and `rejectedPromos`.
- **Rule Partitioning & Mutual Exclusion:** Every rule appears in either `appliedRuleIds` or `rejectedPromos` (never both), at most one rule per `exclusivityGroup` is applied, and non-stackable rules never co-apply with any other rule.
- **Shadow-Diff Identity & Anti-Symmetry (`diff`):** `diff(base, A, A)` is always an exact match (`0.00` deltas), and `diff(base, A, B)` has exact negated financial deltas and swapped added/removed rules compared to `diff(base, B, A)`.

### Microbenchmarks (`npm run bench`)
Run via `tsx src/domain/__tests__/engine.bench.ts` using `node:perf_hooks`:

| Scenario | Iterations | ops/sec | mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `calculate()` — small cart (3 items, 4 rules) | 2,000 | 1,208 | 0.828 | 0.500 | 2.224 | 5.536 |
| `calculate()` — medium cart (12 items, 15 rules) | 1,000 | 217 | 4.616 | 4.009 | 8.056 | 11.925 |
| `calculate()` — large cart (50 items, 40 rules) | 300 | 25 | 40.129 | 38.175 | 58.327 | 68.590 |
| `diff()` — shadow validation (12 items, 15 vs 13 rules) | 500 | 106 | 9.438 | 8.636 | 15.461 | 18.646 |
| `prorateLargestRemainder()` — 50 SKUs | 2,000 | 771 | 1.296 | 0.864 | 3.185 | 6.936 |

### Docker

```bash
# Build production image
docker build -t promo-stack-engine .

# Run production container
docker compose up --build

# Run test suite in container
docker compose --profile test run --rm test
```

## CI & Security Automation
- **CI** (`.github/workflows/ci.yml`): Runs `npm ci`, `npm run typecheck`, `npm test`, and `npm run build` on Node 24 for pushes and PRs to `main`. A second job tests the [promo service](service/README.md) against a local DynamoDB. A third synthesizes its [AWS setup](infra/README.md), with no AWS account.
- **Dependabot Alerts & Auto-Merge** (`.github/dependabot.yml` + `.github/workflows/dependabot-auto-merge.yml`): Weekly grouped minor/patch updates for `npm` (including a coordinated `zod-ecosystem` group) and `github-actions`, plus Dependabot security alert PRs. Automatically verifies (`typecheck`, `test`, `build`), approves, and enables squash auto-merge once all checks pass (non-security major updates are never auto-merged).
- **Default-Branch PR Sync** (`.github/workflows/dependabot-update-prs.yml`): Automatically comments `@dependabot rebase` on open Dependabot PRs targeting `main` whenever `main` is updated.
