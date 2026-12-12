# Autobots Cost & Usage Page — Product Spec

Status: Approved (user-approved 2026-12-11 in saved chat)
Date: 2026-12-10
Owner: Abhijeet Vyas
Related: docs/2026-12-10-autobots-cost-page-design.md (discovery + research), docs/plans/2026-12-10-autobots-cost-page.md (earlier plan draft, superseded by this spec chain)

## 1. Executive Summary
monitor.appsforlife.app today tracks infrastructure (OCI/Coolify/Cloudflare) but is blind to what Autobots' paid AI services cost. We add an Autobots page to the same dashboard showing daily consumption, monthly quota used/remaining/total, and remaining credit balances for every paid provider, with over-limit alerts in the existing visual language.

## 2. Problem Statement
Abhijeet runs Autobots on a self-hosted stack and pays for several AI services (Sarvam, AWS Bedrock, LLMAPI.ai, Exa, Brave, Linkup, TinyFish). There is no single place showing how much of each provider's monthly quota or prepaid credits has been consumed or what's left — checks require logging into each provider's console. Risk: silent credit exhaustion mid-month breaks LLM/search features; unnoticed overspend. The infra dashboard exists but covers none of this. Evidence is user-reported (single operator): the current dashboard covers zero of these providers. 🔶 Assumption: usage volume makes manual console checks impractical — user-confirmed demand for automated monitoring; the assumption itself is validated by adoption (does Abhijeet actually use the page weekly in the first month). Risk label: 🔶 credit-exhaustion risk asserted, no recorded incident yet; mitigation is the alert state itself, which is cheap insurance either way.

## 3. Target Users
Primary: Abhijeet (operator of Autobots) — job-to-be-done: open one dashboard and see spend/credits/quotas at a glance, catch low-credit or over-quota states before they break service.
Secondary: none today. 🔵 Open Question: should the page stay unauthenticated like the current dashboard? (cost data is sensitive; current page is already public at monitor.appsforlife.app)

## 3a. Canonical Provider Set (paid only; SearXNG/self-hosted excluded by rule — not billed)
| Provider | Bills for | Billing model | P0 data source |
|---|---|---|---|
| Sarvam | LLM tokens | Prepaid ₹ credits (non-expiring) | Manual env line (top-up history) — NO balance API exists (confirmed Dec 11); P1 live integration dropped |
| AWS Bedrock (Ergo) | LLM tokens | Expiring AWS credits + on-demand | Live: Cost Explorer + Billing API |
| LLMAPI.ai | LLM tokens | Prepaid (mode may be prepaid/payg/subscription/byok per `/v1/credits`) | Live: `GET api.llmapi.ai/v1/credits` (balance + funding mode) + `/v1/me` identity; LiteLLM spend logs for MTD burn (routes through gateway) |
| Exa | Search | $10/mo recurring credits (expiring portion) | Live: team-credits endpoint |
| Linkup | Search | $20/mo replenishing balance | Live: balance header |
| Brave | Search | $5/mo = 2,000 queries/mo quota (reconciled: earlier design-doc line said ~1000 calls — 2,000 is the correct current plan figure per Brave pricing page) | Count-tracked on our side (no quota API) |
| TinyFish | Search/agent | Per-request pay-as-you-go | Manual env line until probe. Card shows MTD spend only (no quota/pool exists); optional manual monthly budget cap via env renders a quota bar |

Glossary: **quota** = monthly-replenishing limit (Brave queries, Linkup balance top-up, Exa recurring); **credits** = prepaid balance, spent down (Sarvam ₹, AWS credits, TinyFish prepaid). A provider may have both (Exa: recurring monthly credits + non-expiring carryover).

## 4. Success Metrics
- Primary: manual provider-console logins per month → 0 (baseline: est. 1/provider/week ≈ 28/month, user estimate) within the first full month after release. Verified by self-report.
- Secondary: time-to-answer "how much credit is left" → < 10s (one dashboard open) from ~15 min (multi-console). Verified: user opens page once.
- Secondary: over-limit awareness — at least once, a pool crossing 80% is observed flagged on the page before any provider console is checked (first occurrence expected within the first quota cycle).
- Guardrails (simplified 2026-12-11): single user, occasional use — no performance budget. Acceptance is a smoke check: both pages load and render without console errors, and zero secret values appear in any API response or rendered HTML (grep check on /api/* responses).

## 4a. Done When (user-observable)
1. Abhijeet opens monitor.appsforlife.app/autobots and, without logging into any provider console, sees for all 7 paid providers a card with spend/usage this month and remaining balance or quota state.
2. Each provider shows one of: normal, warning (≥80% of quota/credits), or over (≥100%) — the visual state is correct against the provider's actual numbers for at least two providers spot-checked against consoles.
3. The daily consumption chart shows per-provider daily spend for the current month for at least the LLM providers (Sarvam, Bedrock, LLMAPI.ai).
4. The existing index page looks and behaves as before (all original panels render with unchanged data sources).

## 5. Solution Overview
### P0
- New "Autobots" page in monitor-dashboard, same design language as existing page (shared theme; index page retrofitted to same shared components).
- Per-provider cards: monthly quota used / remaining / total (where a monthly quota exists); total remaining credits (non-expiring/non-monthly pools, with expiry note where relevant).
- Daily consumption chart: spend (normalized to $) by provider per day for the current month, stacked; separate token-usage view for LLM providers.
- Alert states: ≥80% of quota → warning styling; ≥100% → red/over state, matching existing threshold visuals. AWS credits additionally flagged near expiry.
- Aggregated stat strip: total MTD spend, total remaining credits, providers near limit.
- Live data for AWS Bedrock, LLMAPI.ai (`/v1/credits` balance + gateway spend logs for MTD), Exa, Linkup; count-tracked quota for Brave; manual env lines for Sarvam and TinyFish (Sarvam has no balance API — confirmed Dec 11; probe trigger closed, P1 live Sarvam dropped unless provider ships an endpoint).
### P1
- TinyFish balance integration (if a balance endpoint is found).
- ~~Sarvam live balance integration~~ — dropped: no API exists.
- Burn-rate projection ("credits last N days at current rate").
### P2
- Optional auth on the whole dashboard; email/webhook alert notifications.

## 6. Out of Scope
- **Per-user spend breakdown** (who in Open WebUI consumed what) — provider APIs report org-level spend; per-user attribution is an attribution-layer problem deferred until there's demand.
- **Alert delivery via email/webhooks** (P2) — dashboard visual alerts are the P0 contract.
- **Budget enforcement** — read-only monitoring; no spend capping on providers.
- **Open WebUI per-user usage-counts panel** — usage ≠ cost; provider APIs are org-level; deferred (covered by per-user spend non-goal).
- **Month-over-month delta overview** — nice-to-have; P0 shows current month only; add when a full month of history exists.

## 7. Dependencies & Risks
- **LiteLLM DB**: spend tracking requires adding a small dedicated Postgres to the LiteLLM compose stack (risk: LiteLLM compose change/deploy — mitigation: change is additive, rollback = remove DATABASE_URL).
- **Provider APIs**: Sarvam/TinyFish balance endpoints unconfirmed (mitigation: manual/env-configured quota lines render the same UI; integrate when confirmed). Exa requires Team Management API enabled on the team.
- **Currency mixing**: Sarvam bills ₹, others $ (mitigation: store native currency per provider; normalize to $ for totals with a configurable FX rate, show native in cards).
- **AWS credits expiry data** via Billing API — newly added capability; fallback = env-configured expiry date.

## 7a. Decision Record
- Alert thresholds at 80% warning / 100% over, hardcoded to match the existing dashboard's threshold visuals (alternative considered: per-provider configurable — rejected for P0 simplicity; revisit with P1).
- Currency: NO normalization/FX conversion (alternative considered: static or daily FX rate — rejected by user Dec 10). Each provider displays its native currency: Sarvam in ₹, all others in $ (only Sarvam bills in rupees). Totals strip shows per-currency sums (₹ total, $ total), never a mixed single number.
- **T8 amendment (2026-12-12, user-confirmed):** the sole exception is Sarvam **MTD display conversion** at fixed **₹90 = $1**, used for the USD MTD roll-up and Inference subtotal. Every such value is marked as an assumption (`assumed @ ₹90/$`). Sarvam's own card and remaining balance remain native ₹; all other balances stay native-currency. This is a fixed display assumption, not live FX.
- Alerts are dashboard-visual only in P0 (alternative: notifications — deferred to P2 as explicit scope).
- Index retrofit rides in this change for UI consistency (product benefit: both pages stay one mental model; refactor cost is small since it's CSS extraction, not logic change).

## 8. Open Questions
| Question | Owner | Resolve by | How it resolves |
|---|---|---|---|
~~Should monitor.appsforlife.app stay unauthenticated?~~ RESOLVED Dec 10: monitor.appsforlife.app sits behind Cloudflare authentication; no separate dashboard auth needed. (Accepted risk noted, now moot.) |
| Sarvam balance: probe undocumented API vs manual ₹ line? | Abhijeet | end of P0 build | Probe script runs with key from Coolify; if inconclusive, manual line ships in P0, probe continues in P1. |
| LLMAPI.ai prepaid balance endpoint existence | Abhijeet | end of P0 build | Probe; fallback already covered (LiteLLM spend logs = usage/cost path). |

## 9. Session handoff (Dec 10, chat closed)

Spec status: product spec PASSED fresh sub-agent review (round 2). User resolutions this session:
- FX/conversion dropped — native currency display only (₹ for Sarvam, $ for everything else; per-currency totals).
- Auth resolved — monitor.appsforlife.app is behind Cloudflare authentication; no dashboard auth needed (P2 auth dropped as unnecessary).
- Remaining open questions for the user (from §8):
  1. **Sarvam balance source**: we can either probe Sarvam's undocumented balance API with your SARVAM_API_KEY (may not exist — balance may be dashboard-only on indus.sarvam.ai), or simply show a manual "₹ credits remaining" line you update when you top up. Which do you prefer / shall we try the probe?
  2. **LLMAPI.ai balance**: unknown whether LLMAPI.ai has a balance/credits endpoint for its prepaid account. OK to probe with the key you'll put in Coolify env, falling back to LiteLLM spend logs (spend-only, no balance)?

Next steps (new session): 1) answer the two questions above; 2) write engineering spec (autobots-engineering-spec) from this spec → fresh spec review; 3) worktree implementation (autobots-build-review); 4) provider probes once keys set in Coolify env on monitor-dashboard; 5) build + browser QA (autobots-browser-qa) + review MR. Note: p95/RSS performance guardrails were dropped 2026-12-11 (single user, occasional use) — do not re-add them.

Artifacts: docs/specs/2026-12-10-autobots-cost-page-product-spec.md (this), docs/2026-12-10-autobots-cost-page-design.md (research + API facts), docs/plans/2026-12-10-autobots-cost-page.md (early plan draft, superseded by spec chain).
