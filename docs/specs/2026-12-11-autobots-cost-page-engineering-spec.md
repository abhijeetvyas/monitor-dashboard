# Autobots Cost/Usage Page — Engineering Spec (simplified)

Status: APPROVED 2026-12-11 (inline spec review CONDITIONAL PASS → D14 marked PASS; full spec approved for implementation)
Date: 2026-12-11
Product spec: docs/specs/2026-12-10-autobots-cost-page-product-spec.md (Approved 2026-12-11)
Branch basis: monitor-dashboard repo, main @ f6db4de (+ uncommitted Dec 11 doc edits)
Supersedes: docs/plans/2026-12-10-autobots-cost-page.md, and the 2026-12-11 pre-simplification draft of this file

## 1. Problem & Goal

One page at monitor.appsforlife.app/autobots that shows, for each paid AI provider, what's been used this month and what's left — so Abhijeet (sole user) doesn't have to log into seven provider consoles. That's the whole job. Occasional personal use: no performance budgets, no scaling work, no enterprise process.

## 2. Scope

In: one new page + shared theme with index; per-provider cards with 80%/100% states; a daily spend chart for the 3 LLM providers; manual env lines where no API exists.
Out: per-user attribution, email alerts, dashboard auth (already behind Cloudflare auth), burn-rate projection, direct LiteLLM DB access, any LiteLLM routing change. FX conversion remains out except for the T8 display-only Sarvam MTD amendment below (native currency everywhere else).

**T8 amendment (2026-12-12, user-confirmed):** fixed **₹90 = $1** conversion is permitted only for Sarvam's displayed MTD roll-ups (including the Inference subtotal and USD MTD stat). It is a display assumption, not live FX and not a backend/provider-data change. The conversion must be labelled `assumed @ ₹90/$` wherever those USD values appear. Sarvam's own card, native ₹ MTD, remaining balance, and chart series stay in INR; no other provider or remaining balance is converted.

## 3. Design

### 3.1 Shape (follow the existing app)

The app is a 323-line Express server with one module per data source (`oci.js` pattern). Add the same, nothing more:
- `autobots.js` — provider fetchers + normalization, no express imports, unit-testable.
- `public/autobots.html` + `public/autobots-app.js` — page + 60s refresh (same as index).
- `public/theme.css` — tokens extracted from index.html; both pages use it. No theme.js, no component library.
- `server.js` — `/api/autobots/*` routes; `/api/status` gains autobots booleans.
- `env.example`, `README.md`.

### 3.2 Card shape

One JSON object per provider from `GET /api/autobots/overview`:

```json
{
  "id": "llmapi | sarvam | bedrock | exa | linkup | brave | tinyfish",
  "label": "LLMAPI.ai",
  "configured": true,
  "kind": "credits | quota | spend-only",
  "currency": "USD | INR",
  "balance": { "total": 0, "used": 0, "remaining": 0, "unit": "usd | queries",
               "breakdown": [{ "kind": "recurring | carryover", "total": 0, "used": 0, "remaining": 0 }] },
  "mtd": { "spend": 0, "unit": "usd" },
  "state": "normal | warning | over | unknown",
  "note": "prepaid, non-expiring",
  "asOf": "ISO-8601"
}
```

State rule (server-side, tested): `used/total >= 1` → over; `>= 0.8` → warning; missing data → unknown. Multi-pool providers with a known total per pool evaluate each pool in `breakdown` separately and take the worst state — never aggregate pools into one ratio. TinyFish is `spend-only` (state unknown) unless `TINYFISH_MONTHLY_BUDGET_USD` is set. AWS credits also warn when expiry is within 30 days, over when expired.

T5 clarification (2026-12-12, user-selected remaining-only Exa): Exa’s endpoint reports **remaining** pools only (`credits_usd`, `expiring_credits[].amount_usd`), never original totals. Both Exa pool objects and the overall balance carry `total:null` / `used:null`; threshold state stays `unknown` rather than deriving percentages from invented totals. Exact remaining amounts and per-grant `expiresAt` stay visible. Expiring entries keep the schema’s historical `kind:"recurring"` label for UI compatibility, while the note identifies them as expiring grants; this is a display label, not a claim about the grant cadence. If Exa later exposes totals, the generic worst-pool rule applies automatically.

### 3.3 Provider sources (P0)

| Provider | Balance | MTD spend | Env vars |
|---|---|---|---|
| LLMAPI.ai | `GET api.llmapi.ai/v1/credits` (`credits + credits_bonus`); `/v1/me` identity; 503 → retry once then unknown; `mode != prepaid` → informational only | LiteLLM daily activity, llmapi models | `LLMAPI_API_KEY` |
| Sarvam | Manual: `SARVAM_CREDITS_LAST_KNOWN` + `SARVAM_CREDITS_AS_OF` (no balance API exists) | LiteLLM daily activity, Sarvam models | `SARVAM_API_KEY` (optional) |
| AWS Bedrock | Cost Explorer `GetCostAndUsage` (`RecordType=Credits`); remaining balance via Billing API if it supports it, else spend-only note; expiry from Billing API or `AWS_CREDITS_EXPIRY_DATE` | Cost Explorer, `global.amazon.ergo-1.0` filter | `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_REGION` (existing `AutobotsUsageRead` policy), optional `AWS_CREDITS_EXPIRY_DATE` |
| Exa | `GET admin-api.exa.ai/team-management/credits` (x-api-key); remaining expiring grants + non-expiring carryover as separate pools; no original totals so state `unknown` (see §3.2) | — (balance only) | `EXA_SERVICE_KEY` |
| Linkup | `GET api.linkup.so/v1/credits/balance` (Bearer); read-only/free, returns `{balance}` in USD; balance only, no invented $20 total or percentage | — (balance only) | `LINKUP_API_KEY` |
| Brave | Count-tracked: quota `BRAVE_MONTHLY_QUERIES` (default 2000), used = calls recorded this UTC calendar month | local counter | `BRAVE_SEARCH_API_KEYS` (first key) |
| TinyFish | Manual: `TINYFISH_MTD_SPEND_LAST_KNOWN` + `TINYFISH_MTD_SPEND_AS_OF` (+ optional currency, default USD); optional `TINYFISH_MONTHLY_BUDGET_USD` makes a quota card | manual env | `TINYFISH_API_KEY` (optional) |
| LiteLLM (LLM MTD) | — | `GET {LITELLM_BASE_URL}/user/daily/activity?start_date&end_date` (Bearer `LITELLM_ADMIN_KEY`) | `LITELLM_ADMIN_KEY`, `LITELLM_BASE_URL` |

Brave counter: JSON object `{ "YYYY-MM": count }` persisted to `brave-usage.json` under `/data` (`AUTOBOTS_DATA_DIR` override) so it survives restarts and month rollover. Writes are atomic (temp file + rename); read/count operations never increment. Corrupt/unreadable counters fail closed (card `unknown`) rather than silently resetting to zero. No other self-tracked series — the daily chart uses LiteLLM/Bedrock only; Exa/Linkup/Brave/TinyFish cards show current balance/quota, not invented daily deltas.

Brave call intake: the caller that makes a Brave search records it with `POST /api/autobots/brave/usage`, `Authorization: Bearer $AUTOBOTS_USAGE_TOKEN`, optional JSON `{ "count": 1 }` (integer 1–1000, default 1). The route is disabled (503) until `AUTOBOTS_USAGE_TOKEN` is set; missing/wrong bearer → 401; malformed count → 400. A successful record invalidates the overview cache. Recording counts calls made by our caller, not provider billing truth.

Deployment prerequisites for a *real* (not fixture) Brave count: (1) mount
durable storage at `/data` (or set `AUTOBOTS_DATA_DIR` to an equivalent mounted
path) — container-local storage may not survive Coolify redeploy/replacement;
(2) configure the actual Brave search caller (outside this repo) to POST once
per call and set the same `AUTOBOTS_USAGE_TOKEN` on caller and dashboard. If the
caller is not wired, the card remains a local zero signal, never provider
billing truth. The T7 env/README task must surface both prerequisites.

### 3.4 Routes

- `GET /api/autobots/overview` — all cards via `Promise.allSettled` (one failure → that card `unknown`, rest render); 5-min cache.
- `POST /api/autobots/brave/usage` — bearer-protected (`AUTOBOTS_USAGE_TOKEN`) local Brave counter intake; see §3.3.
- `GET /api/autobots/daily?month=YYYY-MM` — per-day spend/tokens for the 3 LLM providers only; native currency per point, never a combined total.
- `GET /api/debug/autobots` — per-provider reachability/status/ms, key-shape only (length/charset, never values), matching `/api/debug/oci`.
- `/api/status` gains `autobots: {llmapi, sarvam, bedrock, litellm, exa, linkup, brave, tinyfish}` booleans.

### 3.5 Page

`autobots.html`: native-currency stat strip; grouped card grid (Inference / Web search / Other) with inline remaining percentage and no per-card as-of row or progress bar; section MTD subtotals; stacked daily-spend chart (existing Chart.js 4 CDN pin) with separate USD/INR axes; progressive token breakdown (input/cached/output when supplied, total fallback otherwise), multi-select provider filter, cross-provider segment hover highlight, and a plain-text daily summary under the chart. 60s refresh. Nav link from index; `noindex` on both pages.

**T8 amendment (2026-12-12):** the aggregate USD-remaining and Near-limit stat cards are removed. Section subtotals replace the meaningless cross-provider balance sum. Inference = LLMAPI.ai + AWS Bedrock + Sarvam (Sarvam MTD converted for display at the fixed ₹90/$ assumption); Web search = Exa + Linkup + TinyFish (USD; Brave query quota excluded); unknown future providers fall into a neutral Other group. Token mode uses one stacked bar per provider, segmented input/cached/output only when the API actually supplies those fields; otherwise total tokens are shown without inventing a split. Bedrock remains excluded from token mode. Provider filter defaults to all and never refetches.

### 3.6 Edge cases

- 401/403 → card `unknown` + "auth failed", no retry loop.
- Currency: Sarvam ₹ shown as-is on its card and chart series; $ and ₹ totals stay separate; chart uses separate scales. Implements product §7a (supersedes stale §5/§7 FX wording). **T8 amendment:** only Sarvam MTD roll-ups may additionally be displayed in USD at fixed ₹90 = $1 with an `assumed @ ₹90/$` label (see §3.5); remaining balances are never converted.
- MTD windows in UTC; missing days = 0.
- LiteLLM DB absent → Sarvam series `unknown` + "spend logs unavailable" banner; rest render.

## 4. Reuse / libraries

Search date 2026-12-11. This is commodity monitoring, built as a small brownfield module; provider fetchers are plain REST + `fetch` (no official SDKs needed for Sarvam/LLMAPI/Exa/Linkup/Brave).

- GitHub `LLM provider cost credits dashboard open source` → LLMeter (AGPL-3.0; Next.js+Supabase+Resend; supports OpenAI/Anthropic/etc., none of our providers; free tier caps at 1 provider) — rejected, wrong providers + infra weight; its adapter pattern (poll billing API → normalized record) matches §3.1. OpenLLM Monitor (MIT; MongoDB+React proxy) — rejected, duplicates LiteLLM's role.
- npm `@aws-sdk/client-cost-explorer` → official AWS SDK v3, Apache-2.0, Node >=20 — **adopt** (hand-rolled SigV4 for Cost Explorer is commodity auth not worth writing); pin `^3`.
- Chart.js 4 already in index.html — reuse, no new dependency.
- Decision: compose existing Express module pattern + Chart.js with one SDK. No paid dependencies.

Delivery-standard note: greenfield default is Next.js/React/Tremor; exception kept because this is an existing 323-line vanilla app and a rewrite is unjustified (recorded in Decision Log). Tokens come from `theme.css`; WCAG basics apply: semantic headings/labels, keyboard nav, visible focus, status never color-only, 320px no-scroll, reduced motion. QA uses fixture JSON.

## 5. Security

Provider billing data only, no user PII. Credentials live in Coolify env, never logged/echoed; debug route reports key shape only. Access stays behind existing Cloudflare auth; `noindex` as defense-in-depth. All provider calls HTTPS; only at-rest data is `brave-usage.json` (non-secret counts).

## 6. Testing & Rollout

- `node --test` with mocked `fetch` + fixture JSON: normalization/state thresholds, Exa remaining-pool mapping and `unknown` state (worst-pool logic covered with synthetic known totals), Brave persistence/month rollover/corrupt-counter failure, Linkup zero/negative/malformed balances, TinyFish manual/budget cards, LLMAPI mode/503, missing-env → `configured:false`.
- Local `curl` smoke: empty env → `/api/autobots/overview` returns 200 with all `configured:false`; grep responses for `key|token` to confirm no secret values.
- Rollout: merge → manual Coolify redeploy → set env vars (user) → hard refresh. Rollback: revert commit.
- No performance budget: acceptance is "both pages load and render without console errors".

## 7. Tasks

| # | Task | Depends | Acceptance |
|---|---|---|---|
| T1 | `theme.css` extraction + index retrofit + nav link | — | index renders identical (screenshot vs main), `git diff --check` clean |
| T2 | `autobots.js` skeleton: registry, card schema, state rule, allSettled, cache, overview/debug/status routes | — | `node --test` green; empty-env overview 200 all `configured:false`; debug grep clean |
| T3 | LLMAPI fetcher + Sarvam manual card + LiteLLM daily + `/api/autobots/daily` | T2 | fixtures pass; real key matches LLMAPI console (user spot-check); daily payload shape asserted |
| T4 | Bedrock fetcher (Cost Explorer, credits/expiry or spend-only) | T2 | fixture test; real-key MTD matches console (user spot-check) |
| T5 | Exa + Linkup + Brave counter + TinyFish manual card | T2 | fixtures pass; Brave count survives restart; Exa balance matches console |
| T6 | `autobots.html`: strip, cards, chart, token toggle, summary, 60s refresh | T1, T3–T5 | browser QA: 7 cards render, 80/100 states via fixtures, 320px no scroll, keyboard pass, console clean, index unchanged |
| T7 | env.example + README (Coolify env + redeploy steps) | T6 | grep finds every §3.3 var; README steps verified by user on deploy |

WIP = 1; order T1 → T2 → T3/T4/T5 (any order) → T6 → T7.

## 8. Open Questions

| Question | Owner | Due |
|---|---|---|
| Q1: Add dedicated Postgres to LiteLLM compose now or after first ship? (gates T3 real daily data) | Abhijeet | 2026-12-15 |
| Q2: AWS Billing credit API (Nov 2026) exact call/shape — verify before T4 | Abhijeet (console) / agent (shape) | 2026-12-15 |
| Q3: TinyFish real-key probe (per-call cost / any read-only balance endpoint). Linkup shape resolved 2026-12-12: official `GET /v1/credits/balance` | Agent, needs Coolify keys | 2026-12-15 |
| Q4: Sarvam auto-recharge on or manual top-ups? (sets manual-line semantics) | Abhijeet | 2026-12-15 |

Auth: resolved Dec 10 — behind Cloudflare auth, no new layer; `noindex` only.

## 9. Decision Log

| Decision | Date | Rationale | Revisit |
|---|---|---|---|
| No Sarvam API → manual env card | 2026-12-11 | billing is dashboard-only | Sarvam ships an endpoint |
| LLMAPI `/v1/credits` primary | 2026-12-11 | readable at zero balance, mode-aware | contract change |
| Vanilla stack exception (no Next.js/Tremor) | 2026-12-11 | existing 323-line app; rewrite unjustified; D14 marked PASS at review — user-approved 2026-12-11 with product spec (§7a index retrofit) | app outgrows vanilla |
| Reject LLMeter/OpenLLM Monitor | 2026-12-11 | provider fit + infra weight | a tool supports all 7 providers |
| Adopt @aws-sdk/client-cost-explorer | 2026-12-11 | official SDK beats hand-rolled SigV4 | SDK deprecation |
| No p95/RSS guardrails (user simplification) | 2026-12-11 | single user, occasional use; smoke check is enough | page gets shared/team use |
| UTC month windows | 2026-12-11 | provider APIs report UTC | user wants local time |
| Brave self-tracked in JSON | 2026-12-11 | no quota API exists | Brave ships usage endpoint |
| Exa remaining-only pools, no inferred totals/state | 2026-12-12 | endpoint reports remaining, not original pool totals; user selected exact remaining amounts with `unknown` state | Exa exposes pool totals/consumption |
| Linkup `GET /v1/credits/balance` (not a paid search header) | 2026-12-12 | official read-only endpoint returns USD balance; $20 is an eligible top-up cap, not a monthly total/reset | contract change |
| Brave counter intake via bearer-protected POST | 2026-12-12 | count actual calls at the caller and invalidate the 5-min cache after writes; refresh never increments | Brave ships a usage/quota endpoint |
| **T8: Sarvam MTD display-only USD conversion at fixed ₹90/$** | 2026-12-12 | User wants a meaningful Inference/USD roll-up; mark the fixed rate as an assumption wherever shown. Amends locked decision #3; card and remaining balances stay native | User supplies live FX requirement or changes the fixed assumption |
| T8 progressive token breakdown | 2026-12-12 | Show input/cached/output only when real fields exist, otherwise total; never invent a split. One stacked provider bar, multi-select filter, cross-provider segment highlight | LiteLLM exposes a stable cached-token contract |
