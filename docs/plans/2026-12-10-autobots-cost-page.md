# Autobots Cost/Usage Page Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Add an "Autobots" page to monitor-dashboard showing cost, usage and credits for all Autobots services.

**Architecture:** New `autobots.js` backend module (per-provider fetchers, env-gated, cached like the OCI panel) plus `/api/autobots/*` routes in `server.js`, and a second frontend page `public/autobots.html` + `public/autobots-app.js` reusing the existing styling; `public/index.html` gets a nav link.

**Tech Stack:** Node 20, Express, vanilla JS + Chart.js (existing). No new deps.

**Spec:** docs/2026-12-10-autobots-cost-page-design.md

## Global Constraints
- Never commit real secrets; all credentials via Coolify env vars, mirroring `env.example`.
- Every fetcher degrades gracefully: unconfigured provider returns `{ configured: false }`, not an error.
- Cache provider responses 5 min (per OCI cost panel precedent) to respect API rate limits.
- Follow existing code style: `'use strict'`, CommonJS, `timedFetch` pattern.

## Review Focus
- Unconfigured provider → page must still render other providers (test: omit env var, expect `{configured:false}`).
- Provider API 429/error → cached stale value served, error surfaced per-provider not globally.
- Provider returns new/unknown JSON shape → NaN never rendered; guarded formatting.
- Timezone/day boundary in "month-to-date" → UTC, matching oci.js `dayIso` convention.

---

### Task 1: Probe & confirm per-provider APIs

**Files:**
- Modify: `docs/2026-12-10-autobots-cost-page-design.md` (append probe results)
- Create: `scripts/probe-autobots-apis.sh` (curl probes, run manually with keys in env)

**Interfaces:**
- Produces: confirmed endpoint + response shape per provider, recorded in the design doc's table; later tasks consume the shape.

- [ ] Step 1: Probe LiteLLM admin: `GET {LITELLM_BASE_URL/v1}/spend/models` and `/spend/tags` with a master/admin key. Record whether the DB-less gateway serves spend data; if not, note "requires DB" and mark LiteLLM as usage-only source via `/v1/models` route list.
- [ ] Step 2: Probe Bedrock: Cost Explorer `GetCostAndUsage` (us-west-2, SERVICE dimension, month MTD) and CloudWatch `AWS/Bedrock` GetMetricData. Record shapes.
- [ ] Step 3: Probe credit/balance endpoints: Sarvam (`api.sarvam.ai` usage/credits route), Exa (`api.exa.ai` admin/usage), Linkup, Brave (`api.search.brave.com` usage), TinyFish. Record whichever return data with the keys already in Coolify.
- [ ] Step 4: Update design doc table with confirmed endpoint, auth header, response shape, and cost unit per provider. Commit.

### Task 2: Backend module `autobots.js`

**Files:**
- Create: `autobots.js`
- Modify: `server.js` (require + routes + `panels.autobots` in `/api/status`)
- Modify: `env.example` (new vars)
- Test: manual `curl localhost:3000/api/autobots/overview` with fake env vars

**Interfaces:**
- Consumes: endpoint shapes from Task 1.
- Produces: `autobotsConfigured() -> boolean`, `async autobotsOverview() -> { providers: [{id, name, kind: 'llm'|'search', configured, currency, mtdSpend, creditsLeft, usageNote, error}], updatedAt }`; routes `GET /api/autobots/overview`, `GET /api/autobots/<provider>`. Cached 5 min per provider.

- [ ] Step 1: Write `autobots.js` skeleton: `oci.js`-style config gating, one fetcher per confirmed provider, per-provider 5-min cache map, `timedFetch` copied from `oci.js` conventions.
- [ ] Step 2: Implement `autobotsOverview()` aggregating fetchers; any provider error becomes `{configured:true, error}` in its row, never a thrown error.
- [ ] Step 3: Wire routes in `server.js` (`503` when `!autobotsConfigured()`, mirroring OCI routes) and add `autobots` to `/api/status` panels.
- [ ] Step 4: Run `node -e "require('./autobots').autobotsOverview().then(console.log)"` with unset env → all rows `configured:false`, no throw. Then with fake env → fetch errors captured per-row. Commit.

### Task 3: Frontend Autobots page

**Files:**
- Create: `public/autobots.html` (clone of index.html shell, same CSS)
- Create: `public/autobots-app.js`
- Modify: `public/index.html` (nav link to autobots.html)

**Interfaces:**
- Consumes: `/api/autobots/overview` shape from Task 2.
- Produces: rendered page at `/autobots.html`.

- [ ] Step 1: Create `autobots.html` reusing the existing `<style>` block; add top stats strip (total MTD spend, total credits remaining) + provider card grid + stacked daily-spend chart canvas.
- [ ] Step 2: `autobots-app.js`: fetch overview, render cards (spend / credits / usage note / per-provider error state), draw Chart.js stacked bar of daily spend for LLM providers; 60s refresh loop like index.
- [ ] Step 3: Add "Autobots ↗" nav link in `index.html` header and a back link on `autobots.html`.
- [ ] Step 4: Verify locally: `npm start`, open both pages, confirm unconfigured providers show graceful "not configured" cards, no console errors. Commit.

### Task 4: Delivery prep

**Files:**
- Modify: `README.md` or design doc (deploy steps)
- Modify: `env.example`

- [ ] Step 1: Update `env.example` with confirmed provider vars (e.g. `LITELLM_ADMIN_KEY`, `SARVAM_API_KEY`, `EXA_API_KEY`, `LINKUP_API_KEY`, `BRAVE_SEARCH_API_KEYS`, `TINYFISH_API_KEY`, `AWS_*`).
- [ ] Step 2: Document Coolify deploy steps (set env vars, redeploy monitor-dashboard, verify `/autobots.html` live).
- [ ] Step 3: Commit; repo is GitHub-hosted, push or open PR per user's workflow.
