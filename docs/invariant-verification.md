# Invariant-driven verification protocol

This document defines the lightweight, reproducible protocol and receipt schema (`cityscroll.invariant_check.v1`) for checking universal correctness rules on deterministic CityScroll civic-engine code.

It complements — and does not replace or duplicate — existing controls:

- **Architecture observers and canaries** (`tools/reconcile_architecture.mjs`, `tools/backtest_architecture_canaries.mjs`) remain the owners of architecture-decision drift. Do not create a second invariant registry.
- **Integration-evidence classification** (`capabilities/evidence_classification.mjs`) owns the five deployment/integration evidence classes. Never conflate those domain classes with the verification methods defined below.
- **Offline test policy** (`tools/test_network.cjs`) applies to all verification checks: use local synthetic fixtures and mocks, with zero live publisher or external network calls.
- **Scope boundary:** this protocol covers deterministic code and protocols with declared correctness conditions. It does not prove live publisher truth, municipal law, service availability, real-world data completeness, or production deployment health.

## 1. Pre-edit eligibility and rule derivation

Before editing code, make one explicit eligibility decision per change:

- **Eligible (`eligible: true`):** any addition or alteration that could affect a universal correctness rule, including data builders, migrations, query/filter semantics, or configuration governing an invariant.
- **Ineligible (`eligible: false`):** cosmetic-only, purely narrative, data-only snapshot refreshes with no logic change, or performance-only edits with no correctness assertion. Record one non-empty `no_rule_reason`.

For each eligible change:

1. **Derive the rule from policy, schema, or request *before* inspecting implementation details** for the check. Freeze the one-sentence statement, source locator, preconditions, and permitted exceptions before executing.
2. **Do not reverse-engineer unsettled policy.** If a contract is genuinely unsettled, record `status: "blocked"` (or `inconclusive`) with `policy_unresolved` in `unknowns` rather than weakening the rule to match current behavior.
3. **Use an independent oracle** — a truth table, conservation relation, round trip, metamorphic property, or independent reference model. Never call the implementation under test to compute its own expected output.

## 2. Method selection ladder

Choose the strongest applicable method from the ordered ladder below:

| Method | When to use | Allowed claim | Mandatory `coverage` fields |
| --- | --- | --- | --- |
| `proof` | A maintained verifier operates on actual source and discharges the property | Proved only for declared domain and assumptions | `proved_domain`, `assumptions[]`, `checker_outcome` |
| `spec_check` | Ordering across stateful actors, failures, restarts, or retries is the primary risk | Every reachable state/order within model bound; real-code replay tracked separately | `state_bounds`, `explored_states`, `complete`, `trace_corpus` |
| `bounded_check` | Finite input classes can be exhaustively enumerated against real code | Every case in the explicit finite domain tested | `domain`, `enumerated_cases` |
| `property_test` | Input space is open-ended and no stronger prior method fits the budget | `N` cases tried under declared seed and generator dimensions | `cases`, `seed`, `dimensions[]` |
| `no_rule` | Change is ineligible under §1 | Explicit `no_rule_reason`; never `passed` | `reason` (optional) |
| `blocked` | Required authority, tool, or input is unavailable | Explicit blocker; never collapsed into `passed` | `blocker` |

Default to Node's built-in `node:test` runner and deterministic enumeration or a small dependency-free seeded helper. Do not add external dependencies (`fast-check`, solver toolchains, etc.) unless proposed and approved separately.

## 3. Execute, break, restore, retain

For every eligible rule:

1. **Pin inputs:** record `base_sha`, `tested_sha` (commit SHA or documented `worktree:<sha256>` digest), method, tool name/version, clock/bounds/seed, and fixture shapes.
2. **Positive control:** prove at least one reachable happy case succeeds so assertions cannot pass vacuously.
3. **Disposable mutation control (`break_controls`):** in a disposable worktree only, apply a one-change mutation that violates the rule (drop a guard, invert a comparator, collapse an identity key, alter ordering). Demonstrate that the intended assertion fails (not a syntax error), restore original code, verify a clean worktree, and rerun green. Never commit mutant code.
4. **Counterexamples and repairs:** a counterexample on unmutated code is information (`status: "counterexample"`), not a schema error. Preserve the minimized failing input; fix only if clearly within change scope, otherwise split a bounded repair change. Never weaken or shrink a check to hide a real defect.
5. **Retain cheap checks:** commit deterministic `node:test` checks in their owning test family (`test/*.test.mjs` or `worker/test/*.test.mjs`) and regenerate `tools/card-profile/*` via `node tools/derive_card_profile.mjs`. Keep long exploratory runs, raw mutant logs, and per-PR receipt logs out of tracked public Git.

### Pilot budgets

- Routine retained check: target ~1–2 seconds local focused runtime; soft cap ≤10 seconds total incremental default suite impact across the pilot cohort.
- Local exploratory runs (outside CI): ≤60 seconds per property, ≤5 minutes per state specification.

## 4. Receipt schema (`cityscroll.invariant_check.v1`) and validation

Validate any receipt offline with:

```bash
node tools/validate_invariant_check.mjs path/to/receipt.json
```

Key contract rules enforced by `tools/validate_invariant_check.mjs`:

- **Envelope:** `schema` (`"cityscroll.invariant_check.v1"`), `run_id`, `base_sha`, `tested_sha`, `change_key`, `eligible`, `no_rule_reason`, `rules[]`, `timings`, `reviewer`.
- **No false strength claims:** non-`proof` methods cannot claim formal proof; `blocked` and `no_rule` cannot carry `status: "passed"`; `inconclusive` and `counterexample` remain valid terminal statuses.
- **Mandatory break controls for `passed`:** any executable rule marked `passed` must include at least one passing `positive_controls` entry and at least one `break_controls` entry with `outcome: "failed_as_expected"`, non-zero `exit_code`, `restored_rerun: "passed"`, and `worktree_clean: true`.
- **Mandatory limitations:** every rule must declare non-empty `unknowns[]` stating what the check does not establish.
- **Honest defect attribution:** `found_first[]` is strictly for confirmed, unmutated defects revealed first by the verification run and not already caught by baseline ordinary checks. Historical replays, killed mutants, pre-known bugs, and un-replayed model-only counterexamples belong in `also_covers[]` (or remain open model findings), never `found_first[]`. Duplicate or cross-listed `defect_id` values are rejected.
- **Public/private boundary:** receipts validated for public sharing must contain no local home/runner paths, internal URLs, private planning slugs, allowance logs, raw prompts, or private reviewer identities. Do not commit a growing per-PR receipt log into public Git.

Aggregate many receipts with the deterministic rollup in §7. Do not hand-write the counts.

## 5. Independent reviewer rubric

An independent reviewer checks six criteria before accepting a verification receipt:

1. **Specification fidelity:** the rule matches authoritative policy/schema, not a tautology of the implementation.
2. **Oracle independence:** expected values are computed independently of the function under test.
3. **Method honesty:** the claimed method and coverage match what actually executed; limitations are explicit.
4. **Control quality:** reachable happy cases pass, and a one-change mutation fails the intended assertion and restores clean.
5. **Real-code linkage:** model or spec checks distinguish model exploration from replayed real-code execution.
6. **Truthful attribution:** `found_first` vs `also_covers` never double-counts known defects, historical replays, or synthetic mutants.

## 6. Sanitized PR summary template

```markdown
- **Rule:** <one-sentence source-derived property>
- **Method:** <proof | spec_check | bounded_check | property_test> (<bounds / cases / seed / tool>)
- **Positive control:** <reachable happy case that passes>
- **Negative control:** <one-change mutation that failed the intended assertion + clean restored rerun>
- **Limits:** <explicit unknowns / out-of-scope assumptions>
- **Attribution:** <new confirmed defect or known-coverage reference; never conflated>
- **Retained check:** `<repo-relative test path>` (`<reproducible offline command>`)
```

## 7. Deterministic receipt rollup

`tools/rollup_invariant_checks.mjs` reads one `cityscroll.invariant_check_cohort.v1` document and writes one `cityscroll.invariant_check_rollup.v1` summary. The cohort lists each `change_key` and the receipt attempts for that change. The tool accepts only receipts that pass `tools/validate_invariant_check.mjs`. It does not read prose summaries.

```bash
node tools/rollup_invariant_checks.mjs path/to/cohort.json
```

Change-denominated fields, from the canonical receipt of each change:

| Field | Meaning |
| --- | --- |
| `eligible` | `eligible: true` and the receipt validated |
| `excluded` / `no_rule` | `eligible: false` with one `no_rule_reason` |
| `blocked` | Eligible, and no rule reached passed, inconclusive, or counterexample |
| `unassessed` | Missing receipt, invalid receipt, mismatched `change_key`, or conflicting retry |
| `clean` / `inconclusive` / `counterexample` | Eligible checked changes, by strongest terminal rule status |

`checked` is `clean + inconclusive + counterexample`. `assessed` is `eligible + excluded`. The yield denominator is `eligible`. When that count is zero the denominator is `null`, not zero and not an invented rate.

Canonical receipt: among valid attempts for one `change_key`, sort by `tested_sha` then `run_id` and keep the last. Earlier attempts are retries. Identical replays of the same attempt count once. Metrics use the canonical receipt only.

Defect fields use `root_cause_id` when present, otherwise `defect_id`:

- `new_first_confirmed` — distinct roots with a qualifying `found_first` entry that the cohort does not also record as already known or baseline-caught.
- `new_first_fixed` — those roots marked `fixed: true` or `disposition: "fixed"`.
- `marginal_confirmed` — `new_first_confirmed` roots that are still unfixed. `new_first_confirmed = marginal_confirmed + new_first_fixed`.
- `already_known` — distinct pre-known, historical, review-named, or baseline-caught roots, including a first-found claim withdrawn because another change records the same root as already known.
- `false_alarms` — leads marked `false_alarm` that are not a surviving first-found root.
- `open_defects` — unfixed `marginal_confirmed` roots, plus a counterexample rule that names no defect.
- `historical_replays` — distinct roots whose `source_kind` is `historical_replay`.
- `model_only_counterexamples` — unreplayed model leads. They are not `open_defects` and not yield.
- `duplicate_root_reports` — extra changes that repeat a qualifying `found_first` root already counted.

Method counts are rule counts on canonical receipts. The keys are only `proof`, `spec_check`, `bounded_check`, `property_test`, `no_rule`, and `blocked`. Integration-evidence classes are not verification methods; a receipt that uses one does not validate and the change stays `unassessed`.

`mutations.attempts` counts `break_controls` on canonical receipts. `mutations.detected` counts `outcome: "failed_as_expected"`.

Timing and allowance:

- `elapsed_ms`, `cpu_ms`, `ci_incremental_ms`, and `exploration_ms` sum canonical receipts only when every assessed receipt has a number for that field. Otherwise the field is `null`.
- `agent_usage` sums only when every assessed receipt reports the same `metric` and `source`. Otherwise it is `null`.
- `allowance.allowance_log` is always `null` in the public summary. Allowance ledgers and raw prompts are not rollup inputs.

The summary's `claims` stay false for production truth, source completeness, formal verification of the repository, and a blocking merge gate. Replaying the same cohort, in any change or attempt order, produces byte-identical counts.

A cohort that contains a local home path, an internal URL, a runner path, a private field, or prompt text is rejected. The rejection does not copy that text into the summary.

## 8. Advisory shadow mode (14 days, reversible)

Shadow mode is an advisory practice for maintainers. It is not a merge gate. Adopting it, pausing it, or stopping it does not change a ruleset, a required status check, a workflow matrix, or production monitoring.

For each change, before editing, record one eligibility decision:

1. **Eligible.** Derive the rule, run the strongest fitting method (a bounded check is the usual retained check), and validate one `cityscroll.invariant_check.v1` receipt. Keep the retained `node:test` file in its owning test family.
2. **Ineligible.** Record exactly one `no_rule_reason`. Do not mark the change passed.

An independent reviewer reproduces the retained check from the repo-relative `test_locator` and applies the rubric in §5. The receipt's `reviewer.status` records that check. The reviewer does not invent counts.

At a review point, put the cohort's validated receipts through §7. Use that summary for yield, known coverage, mutation detection, timing, and usage. Do not replace it with a hand-written tally. Missing receipts stay `unassessed`. Unknown usage stays `null`.

Private allowance accounting and any private brief injection stay with the private execution owner. Do not commit allowance logs, prompt contents, runner paths, or a growing per-change receipt log to public Git. The public repository keeps the protocol, the validator, the rollup, and the retained checks.

The advisory window is 14 days of per-change eligibility decisions and validated receipts. A later look-back reads a closed window. This document does not close that look-back and does not promote the practice to a required check.

To reverse the practice, stop capturing advisory receipts. Retained unit tests stay. No ruleset edit is required to stop.
