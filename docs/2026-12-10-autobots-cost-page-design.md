# Autobots Cost/Usage Page — monitor-dashboard

## Why
monitor.appsforlife.app currently tracks OCI/Coolify/Cloudflare for projects on the
OCI server. Autobots (the Open WebUI + LiteLLM stack) has its own paid services
whose usage and credits are invisible there. Goal: a dedicated "Autobots" page in
the dashboard showing cost/usage/credits for all Autobots services.

## Services in use (from deploy docs + journal)

| Service | What it is | Billed? |
|---|---|---|
| LiteLLM gateway | `autobots-litellm-gateway:4000`, routes all LLM calls | Free itself; routes to paid providers |
| Sarvam | LLM provider (GLM 5.3, Gemma 4, Sarvam 105B, DeepSeek V4.1) | Paid credits |
| AWS Bedrock | Ergo route (`global.amazon.ergo-1.0`, us-west-2), IAM user `AutobotsUsageRead` | Paid |
| LLMAPI.ai | LLM provider (kimi/qwen/codex routes) | Paid |
| OpenAI | `gpt-5.1-codex-mini` route | Paid |
| TinyFish | TinySearch default web search | Paid credits |
| Exa | Complex search (Auto) | Paid |
| Brave Search | Complex-search fallback | Paid subscription |
| Linkup | Sparse-result supplement | Paid |
| SearXNG | Last-resort search | Self-hosted, free |
| Open WebUI + Postgres + relay | The app itself | Self-hosted, on OCI (already tracked) |

## What APIs can actually return

| Source | Available | Notes |
|---|---|---|
| **LiteLLM** | Spend per key/model/day via `/spend/...` admin endpoints, `get_spend_logs`, virtual-key budgets | Best single source — sits in front of every LLM call. **Caveat:** current gateway runs DB-less (no virtual keys/budgets), and spend logging normally needs the Prisma DB. Either enable the DB or add a lightweight spend-recording sink. |
| **AWS Bedrock** | CloudWatch `AWS/Bedrock` metrics (Invocations, InputTokenCount, OutputTokenCount) + Cost Explorer `GetCostAndUsage` | IAM policy `AutobotsUsageRead` already grants exactly this. |
| **Sarvam** | Usage/credits endpoint to be verified — likely a dashboard/API key balance call | Need to probe `api.sarvam.ai` for a usage/credit route. |
| **LLMAPI.ai** | Unknown — verify whether a usage endpoint exists | If not, track via LiteLLM spend logs only. |
| **TinyFish / Exa / Brave / Linkup** | Most have account/credit APIs (Exa and Linkup expose balances; Brave portal has usage JSON; TinyFish unknown) | Verify each; fall back to LiteLLM-independent manual budget lines where no API exists. |
| **Open WebUI itself** | Per-user/model message counts from its Postgres DB | Usage (not cost) — nice secondary panel. |

## Proposed design

New page/tab "Autobots" in the existing dashboard, same stack (Express + vanilla JS):

1. **Backend endpoints** (gated by env vars, cached like the OCI cost panel):
   - `/api/autobots/litellm/spend` — per-model + per-day spend from LiteLLM admin API (LITELLM_ADMIN_KEY + LITELLM_BASE_URL).
   - `/api/autobots/aws/bedrock` — CloudWatch invocation/token counts + Cost Explorer month-to-date (AWS creds on the dashboard container).
   - `/api/autobots/sarvam/credits` — credit balance probe (once endpoint confirmed).
   - `/api/autobots/overview` — aggregated: this month total, per-provider totals, delta vs last month.
2. **Frontend page** — cards per provider (credits left / MTD spend / tokens), a stacked daily-spend chart across LLM providers, and a search-API credits strip.
3. **Env vars added**: `LITELLM_ADMIN_KEY`, `AWS_ACCESS_KEY_ID/SECRET/REGION` (dashboard-side), `SARVAM_API_KEY`, `EXA_API_KEY`, `LINKUP_API_KEY`, `BRAVE_SEARCH_API_KEYS`, `TINYFISH_API_KEY` as needed.

## Order of work
1. Probe LiteLLM spend endpoints (works today even DB-less? verify) + Bedrock Cost Explorer.
2. Probe Sarvam/Exa/Linkup/Brave/TinyFish credit endpoints.
3. Build the Autobots page with whatever returns real data; stub the rest.

## Updates (Dec 10, later turns)

- Providers corrected: OpenAI removed — gpt-5.1-codex-mini comes from LLMAPI.ai. LLM providers: Sarvam, AWS Bedrock (Ergo), LLMAPI.ai.
- Exa credits endpoint CONFIRMED via docs: GET https://admin-api.exa.ai/team-management/credits (x-api-key: service key) → credits_usd + expiring credits. Team Management API must be enabled on the Exa team.
- Sarvam: single org-wide ₹ credit pool, never expires, 402 when empty. Balance only shown in dashboard (Settings → Billing); no public credit-balance API documented — live probe needed, else track via LiteLLM spend logs + manual top-up line.
- LiteLLM spend tracking REQUIRES its Prisma DB. Decision: dedicated small Postgres container added to the LiteLLM compose stack (NOT shared with Open WebUI's Postgres). Dashboard queries LiteLLM HTTP API (master key), never the DB directly.
- Design: Option A — extract existing bespoke dark CSS into shared tokens/theme; Autobots page + retrofitted index page use the same components. No new UI framework.
- Search quotas (user's plan history): Exa $10/mo recurring credits, Brave $5/mo (~1000 calls/mo), Linkup $20/mo. Defaults overridable via env vars.
- Alerts: dashboard shows red/warning states (80% threshold, matching existing bar-over behavior) when a credit pool or monthly quota is near/over its limit.

## Research findings (sub-agent, Dec 10)

- **LiteLLM Postgres sizing**: 512MB–1GB mem limit, 0.25–0.5 CPU, `shared_buffers=128–256MB`, `max_connections=100`; `DATABASE_URL` pool params `?connection_limit=20&pool_timeout=10`. Spend logs ≈0.5–1KB/row → at ~10k req/day ≈ 0.5–1GB/month disk incl. WAL/indexes; needs pruning job (LiteLLM_SpendLogs DELETE cron) before year one. Sources: docs.litellm.ai/docs/proxy/docker, /spend_tracking.
- **Brave Search API**: $5/mo (or $3/mo annual) = 2,000 queries/month; every plan also gets free monthly credits. No public remaining-quota API — dashboard tracks on our side (response usage fields) or manual quota line. Source: api-dashboard.search.brave.com/documentation/pricing.
- **Linkup**: free professional tier tops balance back to $20/mo; balance queryable via `linkup-balance` response header / balance endpoint — probe with real key.
- **TinyFish**: per-request pricing (TinySearch ~$0/req, TinyAgent $0.016/step, TinyBrowser $0.002/min); no balance endpoint found — probe or manual line.
- **Provider probes resolved (Dec 11)**:
  - **Sarvam: NO credit-balance API** — confirmed via official docs (docs.sarvam.ai/api/platform/billing): balance is dashboard-only (Settings → Billing, "Credits Left"); org-level prepaid pool, non-expiring; calls fail with 402 when empty; optional auto-recharge (threshold + top-up amount). Final decision: manual env line (e.g. `SARVAM_CREDITS_LAST_KNOWN` + `SARVAM_CREDITS_AS_OF`) + LiteLLM spend logs for MTD burn. Note for the card: if user enables Sarvam auto-recharge, the env line tracks the recharge threshold, not a depleting balance. P1 live integration dropped unless Sarvam ships a balance endpoint.
  - **LLMAPI.ai: credits API CONFIRMED** (https://docs.llmapi.ai/api/v1/account):
    - `GET https://api.llmapi.ai/v1/me` (Bearer `LLM_API_KEY`) → user/org/project + `organization.credits`.
    - `GET https://api.llmapi.ai/v1/credits` (Bearer `LLM_API_KEY`) → `{credits, credits_bonus, currency, mode, gated_on_balance}` (+ optional `monthly_cap {limit, used, remaining}` for partner orgs). Readable even at zero balance — good for preflight/alerts. Transient 503 = retryable, NOT zero credits.
    - Dashboard fetcher: use `/v1/credits` as primary (balance + funding mode), `/v1/me` as fallback/identity. Handle `mode` (prepaid/payg/subscription/byok): in non-prepaid modes display credits as informational only, not as admission condition. Env var: `LLMAPI_API_KEY`.
- **AWS credits (Bedrock)**: promotional credits expire (6–12mo typical); Cost Explorer shows `RecordType=Credits` line netted against Bedrock spend; AWS added credit management/balance via Billing console+CLI+API (Nov 2026, aws.amazon.com/about-aws/whats-new/2026/11/aws-credit-splitting-transfers/). Dashboard: Bedrock spend (Cost Explorer) + remaining credit balance (Billing API/CLI) + burn-rate vs expiry alert.
