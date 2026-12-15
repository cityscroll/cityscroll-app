# ADR: Tiered Monorepo Service Contract

| Field | Value |
| --- | --- |
| Status | Accepted |
| Date | 2026-12-14 |
| Scope | Release-blocking boundaries across CI, Cloudflare Pages deploys, and scheduled monitors |
| Supersedes | — |
| Related | `architecture/service-tiers.json`, `tools/service_tiers_guard.mjs`, `.github/workflows/deploy-cloudflare-pages.yml`, `.github/workflows/tier2-civic-monitor.yml`, `.github/workflows/ci.yml` |

## Context

This repository holds both the core procurement / API / bridge spine consumed by
downstream procurement workflows and several broader civic verticals (Land and
Zoning / CARTO maps, Meetings / Community Boards / calendars, Property / Near You,
Civil Service Exams, and Rules / Mandates / Officials).

Two architectural pressures collided when every vertical retained equal
release-blocking authority:

1. **Serving split on immutable Pages hosts.** R2-retired datasets (`git_commit=false`)
   are served in production by the apex Worker on `cityscroll.org/data/*`, not by
   immutable `*.cityscroll.pages.dev` deployment hosts. Running Land CARTO tile,
   Land project-connections, and retired-meeting browser smokes against
   `*.cityscroll.pages.dev` caused persistent deploy failures even when production
   bytes and procurement surfaces were healthy.
2. **Cross-domain CI and freshness blast radius.** Upstream publisher staleness on
   non-procurement datasets or request-budget regressions in Land / Near You /
   Property suites blocked code pushes, merge queues, and procurement changes that
   never touched those verticals.

## Decision

Partition the repository's surfaces and verification gates into two explicit
service tiers declared in `architecture/service-tiers.json` and enforced by
`tools/service_tiers_guard.mjs`:

- **Tier 1 (Release-Blocking Spine):** Procurement read models and data plane,
  Worker API / account / email / search routes, and core Pages bridge routes
  (`/`, `/about.html`, `/agencies/*`, `/contracts*`, `/notices/*`, `/procurements/*`,
  `/vendors/*`). Tier-1 checks gate merges and Cloudflare Pages deployments.
- **Tier 2 (Best-Effort Observational Civic Verticals):** Land / Zoning / CARTO,
  Meetings / legislative / calendar surfaces, Property / Parcels / Near You,
  Civil Service Exams / Guides, and Rules / Mandates / Officials.
  - Tier-2 live browser checks and multi-domain upstream freshness checks move out
    of `.github/workflows/deploy-cloudflare-pages.yml` into a dedicated daily
    observational workflow (`.github/workflows/tier2-civic-monitor.yml`) that runs
    against `https://cityscroll.org` (where Worker `/data/*` serves R2 datasets)
    with `continue-on-error: true` per check and emits a status summary.
  - `deploy-cloudflare-pages.yml` runs `tools/live_url_smoke.mjs --skip-meetings`
    so static deploy verification proves live HTTP 200 HTML and manifest integrity
    without coupling to retired meeting pins.
  - `.github/workflows/ci.yml` scopes Tier-2 functional browser shards
    (`land-interaction`, `land-quality`, `near-search`) and Tier-2 reading-level
    checks (`property_a11y_census.mjs`, `near_you_reading_level.mjs`) to domain
    path filters (`tier2_land`, `tier2_near_you`, `tier2_property`), while keeping
    `procurement-history` and core reading-level checks active on frontend diffs.

## Consequences

- Production Cloudflare Pages deploys succeed or fail strictly on Tier-1 build,
  hosting budget, static origin parity, and procurement smoke health.
- Tier-2 civic verticals remain live and monitored daily against the real apex
  origin without blocking code deploys or forcing R2 proxies into Pages Functions.
- Procurement and Worker pull requests no longer spend CI time or fail on
  unrelated Land, Near You, or Property browser/census checks.
- Re-introducing a Tier-2 blocker into `deploy-cloudflare-pages.yml` or dropping
  domain scoping in `ci.yml` fails `tools/service_tiers_guard.mjs --check`.

## Evidence

- `architecture/service-tiers.json` — canonical Tier-1 / Tier-2 manifest.
- `tools/service_tiers_guard.mjs` — automated contract verifier.
- `test/service_tiers_guard.test.mjs` — regression suite for the tier boundary.
- `.github/workflows/tier2-civic-monitor.yml` — observational Tier-2 monitor.
