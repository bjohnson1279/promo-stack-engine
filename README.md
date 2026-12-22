# promo-stack-engine

A stateless, zero-I/O promotional stacking and rule-evaluation engine in TypeScript (Node.js 22 ESM) with deterministic `calculate()`, shadow-validation `diff()`, and a Fastify REST API wrapper with OpenAPI 3.1 docs and RFC 7807 Problem Details error responses.

## Architecture

### Zero-I/O Domain Layer (`src/domain/`)
Only `decimal.js`, `node:crypto` (`createHash`), and internal domain modules are permitted inside `src/domain/`. No `Date.now()`, no filesystem access, no network calls, and no environment variable reads.

- **`src/domain/types.ts`** — Core domain types (`CurrencyCode`, `Money`, `CartItem`, `PromoEffect`, `ExclusivityGroup`, `PromoRule`, `RejectedPromo`, `AuditEntry`, `PromoEvaluationResult`, `PromoDiffResult`, `DomainValidationError`).
- **`src/domain/prorate.ts`** — `prorateLargestRemainder()` implementing the Largest Remainder (Hamilton) method in integer cents with deterministic SKU ascending tie-breaking.
- **`src/domain/engine.ts`** — `calculate(input)` and `diff(baseInput, legacyRules, candidateRules)` using SHA-256 canonical hashing (`evaluationId`), explicit `asOf` ISO timestamps, and a 5-stage deterministic pipeline:
  1. `MARKET_FILTER` — Market, active window (`asOf`), coupon code, currency, and `minSubtotal` checks. A rule with a `code` applies only when the input's `codes` includes it (case-insensitive).
  2. `PRIORITY_SORT` — Deterministic priority ascending, tie-broken by `rule.id` ascending.
  3. `MUTUAL_EXCLUSION` — `exclusivityGroup` and `stackable: false` conflict enforcement. Runs together with stage 4, one rule at a time, so a rule that gives no discount never blocks a later one.
  4. `PRORATION_APPLY` — Exact penny proration and effect application (`PERCENT_OFF_ORDER`, `FIXED_OFF_ORDER`, `PERCENT_OFF_SKU`, `BOGO`, `FREE_SHIPPING`). Each cart unit can take part in only one BOGO offer, priced net of any earlier discounts.
  5. `ZERO_FLOOR_CLAMP` — Non-negative line/shipping floor enforcement and final audit summary.

### Fastify REST API (`src/api/`)
- `GET /health` — Service health probe.
- `GET /docs` & `GET /docs/json` — Swagger UI and OpenAPI 3.1.0 specification generated from Zod schemas.
- `POST /v1/promotions/evaluate` — Deterministic promotional stacking evaluation.
- `POST /v1/promotions/diff` — Shadow-validation comparison of legacy vs. candidate rule sets.
- All 4xx/5xx responses return RFC 7807 `application/problem+json` payloads.

## Quick Start

```bash
npm install
npm run typecheck
npm test
npm run build
npm start
```

Server defaults to `HOST=0.0.0.0` and `PORT=3000`. OpenAPI UI is available at `http://localhost:3000/docs`.

## Docker

```bash
# Build production image
docker build -t promo-stack-engine .

# Run production container
docker compose up --build

# Run test suite in container
docker compose --profile test run --rm test
```

## CI & Security Automation
- **CI** (`.github/workflows/ci.yml`): Runs `npm ci`, `npm run typecheck`, `npm test`, and `npm run build` on Node 22 for pushes and PRs to `main`.
- **Dependabot Alerts & Auto-Merge** (`.github/dependabot.yml` + `.github/workflows/dependabot-auto-merge.yml`): Weekly grouped minor/patch updates for `npm` and `github-actions`, plus Dependabot security alert PRs. Automatically verifies (`typecheck`, `test`, `build`), approves, and enables squash auto-merge once all checks pass (non-security major updates are never auto-merged).
- **Default-Branch PR Sync** (`.github/workflows/dependabot-update-prs.yml`): Automatically comments `@dependabot rebase` on open Dependabot PRs targeting `main` whenever `main` is updated.
