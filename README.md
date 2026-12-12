# Monitor Dashboard

A small, single-operator dashboard for the Oracle/Coolify host running Autobots.
One Express process serves two vanilla HTML/JavaScript pages:

- **Infrastructure (`/`)** — Coolify resources/health/metrics, Cloudflare zone
  traffic, and Oracle Cloud month-to-date cost/compute usage.
- **Autobots (`/autobots`)** — LLMAPI.ai, Sarvam, AWS Bedrock, Exa, Linkup,
  Brave and TinyFish balances or spend, monthly/daily summaries, and 80%/100%
  quota states. Every source can be absent: its panel/card reports `not
  configured` or `unknown` without breaking the rest of the dashboard.

There is no frontend build step, framework, database, or direct LiteLLM database
connection. Provider/API responses are normalized in small CommonJS modules and
covered by `node:test` with mocked HTTP calls and fixtures.

## Requirements

- Node.js 20+
- npm (the lockfile is committed; use `npm ci`)
- Optional Docker/Coolify access for deployment

The dashboard is intended to stay behind the existing Cloudflare access layer.
Both pages set `noindex`, but that is not a substitute for authentication.

## Local development

```bash
npm ci
npm test
npm start
# http://localhost:3000
# http://localhost:3000/autobots
```

`PORT` defaults to `3000`. Copy the names from `env.example` into your shell or
process manager. **The app does not load a `.env` file itself.** An empty
environment is supported: startup should still succeed, and `/api/status` should
report each optional integration as unconfigured.

### Useful checks

```bash
curl -fsS http://localhost:3000/api/status
curl -fsS http://localhost:3000/api/autobots/overview
curl -fsS 'http://localhost:3000/api/autobots/daily?month=2026-12'
curl -fsS http://localhost:3000/api/debug/autobots
```

`/api/debug/autobots` reports reachability, latency and key **shape only** (for
example length/charset), never credential values. The equivalent Coolify/OCI
probes are diagnostic routes too; do not expose these publicly.

## Configuration

`env.example` is the authoritative complete list, with format notes for every
runtime variable. The groups below explain what each integration needs.

| Area | Variables | Notes |
|---|---|---|
| HTTP | `PORT` | Optional; default `3000`. |
| Coolify | `COOLIFY_BASE_URL`, `COOLIFY_TOKEN` | Both required for resources/health/metrics. The base URL has no `/api/v1` suffix. |
| Cloudflare | `CF_API_TOKEN`, `CF_ZONE_IDS` | Token plus comma-separated zone IDs; powers the 24-hour traffic panel. |
| OCI | `OCI_TENANCY`, `OCI_USER`, `OCI_REGION`, `OCI_FINGERPRINT`, `OCI_PRIVATE_KEY` | API-key signing. Store the private key as one-line PEM with literal `\n` escapes. |
| OCI overrides | `OCI_COMPARTMENT`, `OCI_USAGE_REGION`, `OCI_METRICS_REGION`, `OCI_TELEMETRY_HOST` | Optional. Compartment defaults to tenancy; service regions default to `OCI_REGION`. |
| LiteLLM | `LITELLM_BASE_URL`, `LITELLM_ADMIN_KEY` | Both required for LLMAPI/Sarvam MTD and daily LLM spend/tokens. HTTP API only. |
| LLMAPI.ai | `LLMAPI_API_KEY` | Reads credits; LiteLLM supplies MTD when configured. |
| Sarvam | `SARVAM_API_KEY`, `SARVAM_CREDITS_LAST_KNOWN`, `SARVAM_CREDITS_AS_OF` | Balance is manual because there is no balance API; LiteLLM supplies INR MTD/tokens. |
| Bedrock | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION` | Required for Cost Explorer spend/credits. Uses the `AutobotsUsageRead` IAM policy. |
| Bedrock expiry | `AWS_CREDITS_EXPIRY_DATE` | Optional `YYYY-MM-DD`; warns within 30 days and marks expired afterwards. |
| Exa | `EXA_SERVICE_KEY` | Team-management service key; card shows remaining pools without inventing totals. |
| Linkup | `LINKUP_API_KEY` | Uses the free read-only balance endpoint. |
| Brave quota | `BRAVE_SEARCH_API_KEYS`, `BRAVE_MONTHLY_QUERIES` | Comma-separated keys mark the card configured; monthly quota defaults to 2000. |
| Brave persistence | `AUTOBOTS_DATA_DIR` | Optional; defaults to `/data`. Contains `brave-usage.json`. |
| Brave intake | `AUTOBOTS_USAGE_TOKEN` | Required to enable the internal usage POST; empty means `503`. |
| TinyFish | `TINYFISH_API_KEY`, `TINYFISH_MTD_SPEND_LAST_KNOWN`, `TINYFISH_MTD_SPEND_AS_OF` | Manual MTD spend/date; the API key alone does not invent a balance. |
| TinyFish budget | `TINYFISH_MTD_SPEND_CURRENCY`, `TINYFISH_MONTHLY_BUDGET_USD` | Currency defaults to USD. Quota state only uses a USD budget with USD spend. |

All provider credentials belong in Coolify environment variables or a local
secret store. Never put them in screenshots, tickets, shell history, API
responses, or committed files.

### Currency behavior

Provider balances stay in native currency (`$` and `₹` are not silently mixed).
The T8 UI adds one explicitly labelled exception: **Sarvam MTD is converted for
USD roll-ups at an assumed fixed ₹90 = $1** (including the Inference subtotal).
The Sarvam card, remaining balance and native chart series stay in INR. This is
a display assumption, not live FX.

## API surface

| Route | Purpose |
|---|---|
| `GET /` and `GET /autobots` | Static dashboard pages. |
| `GET /api/status` | Per-panel/provider configuration flags and free-tier reference values. |
| `GET /api/autobots/overview` | Seven normalized provider cards; optional `?force=1` bypasses the 5-minute cache. |
| `GET /api/autobots/daily?month=YYYY-MM` | Daily spend/tokens. Missing days are zero; malformed months return `400`. |
| `POST /api/autobots/brave/usage` | Authenticated local Brave call counter (see below). |
| `GET /api/debug/autobots` | Provider reachability and key shape only. |
| `GET /api/coolify/resources` | Coolify resources and current metrics when configured. |
| `GET /api/cloudflare/traffic` | Cloudflare traffic when configured. |
| `GET /api/oci/cost`, `/api/oci/metrics`, `/api/debug/oci` | OCI data/diagnostics when configured. |
| `GET /api/debug/coolify` | Coolify reachability and token-shape diagnostics when configured. |

Provider failures are isolated: one unavailable provider should not blank the
others. Outbound provider calls use timeouts so a hanging provider returns a
controlled error rather than a proxy timeout.

## Brave usage intake and durable storage

Brave has no quota API. The dashboard only counts calls that the **external
Brave search caller** reports; refreshing the dashboard never increments the
counter. That caller must:

1. Use the same `AUTOBOTS_USAGE_TOKEN` as the dashboard.
2. Send one authenticated request per Brave search call:

   ```bash
   curl -fsS -X POST https://monitor.example.com/api/autobots/brave/usage \
     -H "Authorization: Bearer $AUTOBOTS_USAGE_TOKEN" \
     -H 'Content-Type: application/json' \
     -d '{"count":1}'
   ```

   `count` is optional, defaults to `1`, and must be an integer from 1 to 1000.
   Missing/wrong bearer returns `401`; unset `AUTOBOTS_USAGE_TOKEN` returns
   `503`. Successful writes invalidate the overview cache.
3. Point `AUTOBOTS_DATA_DIR` at a **persistent volume** in both the dashboard
   and caller deployment. The default is `/data`, and counts live in
   `brave-usage.json` with atomic writes and UTC-month keys.

For Coolify, mount a durable volume at `/data` (or set `AUTOBOTS_DATA_DIR` to an
equivalent mounted directory). A container-local `/data` can lose its counter on
redeploy/replacement. A corrupt/unreadable counter intentionally fails closed as
`unknown` rather than resetting usage to zero.

## Deploy to Coolify

The repository ships a `Dockerfile` using Node 20 Alpine, `npm ci --omit=dev`,
and the committed lockfile. It copies all runtime modules (`server.js`,
`oci.js`, `autobots.js`, `bedrock.js`, `search-providers.js`) and `public/`.

1. Merge the reviewed PR into `main` (humans only; never push directly to
   `main`).
2. In Coolify, set the environment variables from `env.example` for the
   integrations you want. Leave unused groups empty.
3. Configure a persistent volume at `/data` for `brave-usage.json`.
4. Deploy/redeploy the existing application from the merged commit. Verify the
   first real Docker build in Coolify logs.
5. Configure the external Brave caller with the same usage token and durable
   data path, if Brave quota tracking is desired.
6. Open `/` and `/autobots` through the normal Cloudflare-authenticated URL.
   Check that configured cards load, unconfigured cards degrade gracefully,
   and the browser console has no errors.
7. Verify a few values against provider consoles where possible (LLMAPI,
   LiteLLM, Cost Explorer, Exa) and record the result in the project journal.

Rollback is the normal Coolify redeploy of the previous known-good commit; the
Brave counter stays on the mounted volume. Never put provider keys in the
repository or Docker image.

## Project layout

```text
server.js              Express routes and static hosting
oci.js                 OCI signing, cost, telemetry and probes
autobots.js            Provider registry, normalization, daily aggregation
bedrock.js             AWS Cost Explorer credits and spend
search-providers.js    Exa, Linkup, Brave counter and TinyFish
public/                Vanilla pages, app scripts and shared theme.css
test/                  node:test unit/route/documentation-drift tests
Dockerfile             Production container (no build step)
env.example            Complete environment reference
docs/                  Approved product and engineering specifications
```

Provider modules deliberately do not import Express, so their behavior remains
testable without a web server. Tests use mocked fetch/clients and temporary
directories; they do not call paid provider APIs. One exception worth knowing:
tests that construct the Express app need `npm ci` first because route modules
load Express.

## Process and review

This work follows the Autobots T2 spec chain. The approved engineering spec is
`docs/specs/2026-12-11-autobots-cost-page-engineering-spec.md`; its T7 task is
the environment/README work. Keep one Git worktree per task, run
`npm test`/`git diff --check`, and perform release review before any push.

**Push, PR update, merge and deploy are separate human-approved steps.** In
particular, never push directly to `main`; use a task branch and a pull request.