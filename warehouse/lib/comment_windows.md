# Contract Comment Window Measurement Contract (`contract_comment_window.v1`)

Module: [`warehouse/lib/comment_windows.mjs`](./comment_windows.mjs)  
Verification suite: [`test/comment_window_measurement.test.mjs`](../../test/comment_window_measurement.test.mjs)

## Purpose

`measureCommentWindow()` separates two questions that must never be collapsed:

1. **Printed interval (date arithmetic):** How many New York civil calendar days separate the official publication date from the explicit printed written-comment closing date?
2. **Legal applicability (versioned rule screen):** For each child proposal covered by the notice, how does the printed maximum and procurement metadata map onto the rule version in force at publication?

Keeping these calculations strictly independent ensures that a malformed dollar figure, an unresolved renewal, or a contested exception never erases a valid timing observation, and that a measurable short interval is never emitted as an automated finding of illegality.

## Notice-Level Measurement Schema

Each record emitted by `measureCommentWindow(notice, options)` conforms to `contract_comment_window.v1`:

| Field | Type | Description |
| --- | --- | --- |
| `schema_version` | `"contract_comment_window.v1"` | Immutable schema identifier. |
| `request_id` | `string \| null` | City Record request identifier. |
| `agency_name` | `string \| null` | Publishing agency name. |
| `section_name` | `string \| null` | Original City Record section label. |
| `type_of_notice_description` | `string \| null` | Original City Record notice type. |
| `official_notice_url` | `string \| null` | Canonical CROL notice URL. |
| `observed_at` | `string \| null` | Caller-supplied observation timestamp (never read from ambient clock). |
| `vintage` | `string \| null` | Source snapshot date or release vintage. |
| `input_digest` | `string` | Deterministic SHA-256 hex digest over canonicalized notice input fields. |
| `disposition` | `"measured" \| "unresolved" \| "excluded"` | Reconciles every candidate into exactly one bucket. |
| `exclusion_reason` | `string \| null` | Present when `disposition === "excluded"` (e.g., `live_hearing_or_venue_present`, `outside_contract_comment_family`, `missing_written_comment_evidence`). |
| `review_reasons` | `string[]` | Non-empty whenever the notice requires separate review (`deadline_evidence_conflict`, `missing_explicit_comment_deadline`, `reversed_dates`, `publication_date_discrepancy_resolved_to_print_issue`, or invalid date reasons). |
| `publication` | `object` | Resolved `publication_day`, `resolved_from`, `official_issue_day`, `official_issue_page`, `official_issue_url`, `online_start_day`, and `discrepancy`. When official print `issue_date` and online `start_date` disagree, `publication_day` resolves to the official print issue and both versions remain cited. |
| `deadline` | `object` | Output of the shared parser (`worker/src/lib/action_registry.mjs`): `day`, `local_time` (`null` for date-only text), `operator`, `precision` (`"day" \| "hour" \| "minute"`), `source_span`, `conflicts`, and `timezone` (`"America/New_York"`). |
| `interval` | `object` | Pure civil-day calculation: `days` (integer or `null`), `band`, `is_short`, `is_measured`, `needs_review`, `same_day_meaning`, `reason`. |
| `rule_version` | `string` | Versioned rule key applied at publication (default `nyc_charter_326_ppb_2_11_v1`). |
| `rule_in_effective_period` | `boolean` | Whether `publication_day` falls inside the verified rule effective period. |
| `proposals` | `ProposalMeasurement[]` | Child proposal records evaluated independently of notice timing. |
| `lineage` | `object` | Revision placeholders (`prior_references`, `successor_references`, `supersession_basis`) populated by downstream history reducers. |
| `no_illegality_finding` | `true` | Structural guard: records report typed observations, never legal verdicts. |
| `inferred_payment` | `false` | Structural guard: proposed maxima are never treated as awards, registrations, or payments. |

### Interval Bands (`interval.band`)

Civil-day differences subtract UTC calendar ordinals of valid civil dates (`deadline_ordinal - publication_ordinal`), making arithmetic immune to leap days and `America/New_York` DST transitions:

- `zero` (`days === 0`): Printed deadline falls on the same civil day as publication (`same_day_meaning: "same_civil_day_not_zero_hours"` — never zero hours).
- `one_to_six` (`1 <= days <= 6`): Short printed window.
- `seven_or_more` (`days >= 7`): Control / adequate printed interval.
- `reversed` (`days < 0`): Deadline precedes publication; routes notice `disposition` to `"unresolved"` with `review_reasons: ["reversed_dates"]`.
- `unknown` (`days === null`): Excluded notice, missing/invalid date (such as February 30), or conflicting deadline evidence.

## Child Proposal Schema (`proposals[]`)

A single notice can cover one or many proposed contracts (multiple vendors / E-PINs). Notice counts and proposal counts are always kept separate.

| Field | Description |
| --- | --- |
| `proposal_id` | Stable child identifier (`<request_id>#<epin>` or caller-supplied `proposal_id`). |
| `epin` | Raw E-PIN preserved verbatim without fuzzy repair. |
| `vendor_name` | Proposed contractor name when published. |
| `amount` | Exact integer-cent parse (`status: "parsed" \| "malformed" \| "missing"`, `raw`, `cents`, `amount_basis: "proposed_maximum"`, `inferred_payment: false`, `reason`). Malformed currency text such as `$1,312.500.00` is stored verbatim with `cents: null` and never silently repaired. |
| `applicability` | Per-proposal screen under the bound rule version (`status`, `rule_version`, `effective_from`, `effective_to`, `citations`, `threshold_cents_exclusive`, `threshold_met`, `exceptions`, `non_exempt_factors`, `review_bucket`, `no_illegality_finding: true`, `inferred_payment: false`). |

### Applicability Rules (`nyc_charter_326_ppb_2_11_v1`)

- **Effective period:** Starts `2025-05-21` (MOCS written public-comment transition). Dates outside the verified period receive `status: "outside_verified_period"` while civil-day arithmetic still executes normally.
- **Strict threshold:** Proposals strictly over `$100,000.00` (`> 10_000_000` cents) clear the threshold (`$100,000.00` is `not_covered_threshold`; `$100,000.01` is covered unless an exception applies).
- **Malformed or missing amount:** Produces `status: "scope_undetermined"` on that proposal only; the notice's valid timing observation and sibling proposals remain intact.
- **Non-exempt factors (never waive notice):**
  - `PPB §1-02(e)` is recorded strictly as source-selection relief only (`waives_public_comment: false`).
  - City Council discretionary funding alone does not waive public comment notice (`waives_public_comment: false`).
- **Exception screening (source and rationale preserved; routed to `review_bucket: "exception_review"`):**
  - Known exemptions (`status: "exempt"`): standard competitive sealed bidding (without best-value qualification), prequalified vendor sealed bids (without best-value qualification), emergency procurement, accelerated procurement, litigation procurement, verified qualifying renewals, and verified materially unchanged same-party contracts at or below `$10,000,000.00`.
  - Unresolved or qualified cases (`status: "exception_review"`): unresolved renewals lacking qualifying verification, competitive sealed bids with best-value qualification, and unverified same-party unchanged claims.
  - Same-party contracts above `$10,000,000.00` exceed the statutory cap (`not_applicable`) and remain covered.

## Reconciliation Summary (`summarizeCommentWindows`)

`summarizeCommentWindows(records)` reconciles:
- Notice counts (`candidates === excluded + unresolved + measured`, with `measured === zero + one_to_six + seven_or_more` and `short === zero + one_to_six`).
- Distinct sorted `publication_days` and `measured_publication_days`.
- Separate `proposal_counts` and exact integer-cent `proposed_maxima.usable_cents` (counting each distinct proposal with an unambiguous valid amount once, never inferring awards or spending).
- `by_agency_month` breakdowns with source request IDs behind every bucket.

## Verification

Run the offline fixture suite directly:

```bash
node --require ./tools/test_network.cjs --test test/comment_window_measurement.test.mjs
```

See [`test/comment_window_measurement.test.mjs`](../../test/comment_window_measurement.test.mjs) for the table-driven matrix keyed by `request_id` and `rule_version`.
