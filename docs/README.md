# Open Dictionary — docs index

Categorized index of everything under `docs/`. The root [`README.md`](../README.md)
is the entry point for the whole project; this file indexes the long-form
documents only.

> **Browser extension docs live separately** — see
> [`extension/README.md`](../extension/README.md) → *"Documentation index"*
> (extension has its own `RELEASE.md`, `STORE_LISTING.md`, design doc, phase
> tracker, and Firefox-port notes).

---

## Start here

| Doc | What it covers |
|---|---|
| [`architecture.md`](./architecture.md) | **As-built architecture.** System, deployment and module diagrams; the lookup pipeline step by step; the LLM provider layer, streaming and fusion; cost control; the data model; auth; the web app and the extension; failure behaviour. Also the tech stack and codebase size at a glance. |
| [`learning-guide.md`](./learning-guide.md) | **Staged reading order for learning the codebase.** Twelve stages, each with files to read, the concepts they rely on, an experiment to run and questions with answers; plus recurring patterns, exercises, known rough edges and a glossary. |
| [`frontend-guide.md`](./frontend-guide.md) | **Frontend study guide.** The web app and extension in depth: data flow, streaming UI, state, styling, performance, extension architecture; review findings and exercises. |
| [`interview-frontend.md`](./interview-frontend.md) | **Frontend interview talking points.** Pitch, stories, trade-offs, likely questions and live-coding practice. |

---

## Design docs (architecture rationale)

Read these for the *"why"* behind a subsystem. They are point-in-time documents:
each records the design as it was decided, with an "as built" or
"implementation notes" section where the code later diverged. For how things
work today, prefer [`architecture.md`](./architecture.md).

| Doc | What it covers |
|---|---|
| [`design-translation-cache.md`](./design-translation-cache.md) | Full design rationale for the translation cache + LLM provider tier (the core lookup pipeline). |
| [`design-admin-portal.md`](./design-admin-portal.md) | Admin portal design — runtime provider CRUD, latency lab, playground, audit log. See **§18** for as-built delta. |
| [`design-admin-cache-entries.md`](./design-admin-cache-entries.md) | Admin **Entries / Reports** pages — browse/search/delete cached translations + triage user reports. See **§17** for as-built delta. |
| [`design-user-activity-log.md`](./design-user-activity-log.md) | Admin **Activity** page — per-lookup activity log (word, IP, device) + aggregated summary for user-behavior/growth analytics. |
| [`design-llm-abuse-guard.md`](./design-llm-abuse-guard.md) | LLM token-spend protection (per-IP daily LLM budget, bot refusal, IP/CIDR blocklist), admin **Clients** page, **Added by** attribution on Entries, privacy constraints. Includes the 2026-10-30 GPTBot incident write-up. |
| [`design-llm-usage-quotas.md`](./design-llm-usage-quotas.md) | Who can trigger paid LLM generations, how many, on which model, and how people pay for more. Covers the owner (unlimited, full model setup), anonymous / unverified / verified-email tiers, a paced free budget ($1 a day, $5 a month), one metered model for strangers, cost metering from real token usage, and prepaid credit top-ups through Stripe Checkout (Managed Payments). **Quotas and usage implemented (not yet deployed); payments deferred** (see §15, "As built"). |
| [`design-geo-load-balancing.md`](./design-geo-load-balancing.md) | Multi-region (SG / US / EU) deployment design — route each user to the nearest VPS. **Draft · not yet implemented.** |
| [`ui-i18n-and-themes.md`](./ui-i18n-and-themes.md) | Dark/light theming + UI i18n design. |

---

## Security

| Doc | What it covers |
|---|---|
| [`security.md`](./security.md) | Threat model, findings & mitigations, and operational hardening recommendations. |

---

## Operations & planning

| Doc | What it covers |
|---|---|
| [`llm-provider-operations.md`](./llm-provider-operations.md) | Production LLM provider behavior: config sources, timeouts/fallbacks, admin switching, NewAPI/Responses and OpenRouter notes, and the **lookup latency design** (parallel core/extras calls, reasoning-off ladder, streaming endpoint, fusion upgrade). |
| [`to-do-geo-load-balancing.md`](./to-do-geo-load-balancing.md) | Phase-by-phase implementation checklist for `design-geo-load-balancing.md` (provisioning, mesh, routing, cutover). |
| [`to-do-llm-usage-quotas.md`](./to-do-llm-usage-quotas.md) | Phase-by-phase implementation checklist for `design-llm-usage-quotas.md` (measure, extension release, route & enforce, payments, tune), including the owner-side Auth0, Stripe and legal steps. |

---

## Assets & how-to

| Doc | What it covers |
|---|---|
| [`favicon.md`](./favicon.md) | Regenerating the favicon/icon raster assets (PNG + JPEG) from `public/favicon.svg` via `rsvg-convert` — plus the `sips` gotcha and the extension store-icon recipe. |
