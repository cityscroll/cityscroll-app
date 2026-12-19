# D1 release policy v1

This policy makes D1 release control the default for the Worker release. The
operating budget report links here.

## When publication is considered

The Worker workflow runs for pushes to `main` only when its `on.push.paths`
filters match. The filters cover the Worker, shared runtime and data inputs,
builders, warehouse inputs, and this workflow. A manual `workflow_dispatch` is
also available for an operator-directed retry or recovery action.

The workflow computes the D1 deploy fingerprint before it reads the last
published fingerprint. The publication gate then compares the two. An
unchanged fingerprint produces a visible receipt with `outcome: "skipped"`,
`reason: "fingerprint-unchanged"`, and zero writes. A changed fingerprint is
the only ordinary trigger for D1 publication; the manual force input is an
explicit operator bypass and remains visible in the decision evidence.

## Ordinary publication path

The ordinary path is the fenced, idempotent delta path:

1. Capture the partition snapshot and produce a partitioned delta plan.
2. Claim a generation fence before writing.
3. Apply keyed delta-upsert batches with bounded retries. The fence is settled
   before the first write and re-checked at every batch boundary. A run whose
   generation is below the one the fence already holds is stale and is rejected
   before any mutation becomes visible, leaving a receipt that names both the
   stale generation and the current one; the current generation stays
   publishable. Each batch commits a deterministic checkpoint row in the same
   D1 import transaction as its application mutations. A retry or later run
   recovers that marker and does not replay the completed batch. Batches are
   capped at the canary row bound. Canary batches use their full-plan
   identities, so the wide phase does not reapply the canary slice. A change
   above the policy's `large_change` bounds (`max_live_ops` or
   `max_live_deletes`), or one that deletes at least half of a non-trivial
   table, never runs delete-then-insert against the served table. It is staged
   into generation-scoped shadow tables in bounded batches and applied in one
   final atomic swap transaction, so readers see either the complete previous
   table or the complete new table, never a partially refilled one. Rebuilds
   use the same shadow-swap transaction instead of truncating a live table. The
   live canary skips a staged model and does not apply a destructive prefix to
   it; the complete post-swap reconcile proves the staged rows.
4. Run the bounded canary and stop on any finding, watermark mismatch, or
   failed representative query. A changed partition that fits the row bound is
   proved whole. When every changed partition is larger than that bound, the
   canary proves a prefix of the first partition's batches, at most
   `canary.max_rows` operations, including a parent row and its companion rows
   when those rows lead the batch. The row bound stays in place. Reconciliation
   still covers every changed row after the wide publish.
5. Reconcile every partition changed by the accepted generation before it can
   serve. The reconcile bounds apply to each finite verification unit, not to
   the generation's cumulative size: partitions are grouped into windows of at
   most `reconcile.max_partitions`, and each table is scanned in key ranges and
   target pages of at most `reconcile.max_rows`. Reconciliation stops after
   `abort_threshold.max_findings`; any finding or incomplete scan is not
   consistent and cannot be promoted.
6. Retain the publication decision, batch, canary, reconcile, generation, and
   zero-write evidence as the append-only local JSONL receipt and the retained
   workflow artifact; the best-effort KV mirror is supplementary.

The checked-in policy data in `worker/d1-release-policy.json` owns the canary,
reconcile-window, reconcile-chunk, abort, budget, and rollback bounds. The
policy check verifies this workflow order and refuses a rebuild reference in
the ordinary path.

Receipt `estimated_writes` and `observed_writes` fields count application-row
mutations represented by the delta batches. An observed count means the batch's
transactional checkpoint proves those mutations committed. The counts exclude
checkpoint and other control-plane writes, and they are operational counters,
not Cloudflare billing totals; the provider invoice remains authoritative.

## Exceptional rebuild and rollback

A full rebuild is exceptional: use the [D1 explicit rebuild procedure](d1-explicit-rebuild-v1.md)
for a schema or key migration, corrupted derived state, or a deliberately
selected backfill. It is staged, bounded, receipt-producing, and must reconcile
before serving; it is never silently selected by an ordinary push.

The `disable_incremental_publication` workflow input is the rollback flag. When
true, it pauses incremental publication, keeps the decision and receipt
evidence, and leaves recovery to the bounded, operator-controlled explicit
rebuild procedure. It does not switch ordinary pushes to a full rebuild. The
policy field `incremental_publication.enabled` remains true so the default is
incremental publication when the flag is not set.

If a published generation fence points to a missing generation-qualified KV
snapshot, the ordinary deploy records `bootstrap_required` recovery evidence,
retains the newly captured current snapshot, withholds the keyed delta path,
and runs an unattended explicit rebuild that republishes the current baseline
and writes a fresh generation-qualified snapshot before completing the fence.
The next deploy can then plan and apply a delta. The missing baseline is never
treated as an empty or zero-row prior. A claim abandoned before it is accepted
still names the published generation it superseded, and the next deploy plans
a delta against that snapshot instead of rebuilding. A keyword-search rebuild
stages its replacement rows in shadow tables and swaps them in one atomic
transaction, so an exact contract or PIN search is not emptied while the
rebuild is in progress. The `disable_incremental_publication`
kill switch pauses both ordinary deltas and this recovery path. Operator-
directed rebuilds remain available through the separate explicit rebuild
workflow.

### Interrupted missing-snapshot recovery

Recovery checks the generation before each transaction. It renews the lease
when four minutes or less remain. That margin covers a 90-second write, a
90-second confirmation and one minute of headroom. New batches stop after
five minutes without a committed batch or 75 minutes in total. The limit
controls admission. It never interrupts an in-flight transaction to admit a
new writer.

A failed command can still have committed. Check the generation, holder,
fingerprint and batch checkpoint against the atomic D1 marker. A positive
match proves the transaction completed. An absent marker alone cannot prove
a failed transaction while the remote command may still be pending. Keep
the recovery fenced if the outcome is unknown, even after the lease expires.
Both cleanup paths refuse to abandon an unconfirmed write. A replacement
runner also refuses to reclaim an expired, accepted recovery. Resolve the
outstanding transaction and reconcile the published data and snapshot before
explicitly abandoning that generation or completing it with verification
evidence. Preserve the last good snapshot throughout recovery.

A later runner may continue that same generation only at a proved boundary.
The manifest fingerprint, the input revision, and the preserved snapshot key
must all match. Batches whose durable transaction marker is already committed
are not written again. A killed runner, a missing proof, a changed input, a
pending remote transaction, or a second live claim stops the resume. Nothing
in that refusal abandons the generation or replaces the preserved snapshot.

## Watermark provenance in a receipt

Each model in a publication receipt carries the lexicographic extremes of its
partition watermarks, recorded exactly as the source published them. A watermark
is the manifest's source snapshot field, and that field has two published forms:
a single instant, and a composite of the vintages of every source that fed one
partition, joined on `|`. The preferred composite form names each contributing
source as `name=vintage` (`tools/lib/keyed_watermark.mjs` `composeKeyedWatermark`)
so the token stays byte-stable across rebuilds when the inputs are unchanged,
gains a component whenever that model gains a source, and can be compared per
source. Legacy anonymous composites (sorted stamps without names, sometimes with
a published row count as a bare first component) remain readable for already-
published snapshots and for producers that have not yet switched to keyed form.

A receipt therefore bounds a watermark as a composite rather than as a single
instant: at most 1024 characters, at most 32 `|`-joined components, and at most
120 characters per component, with a secret-shaped component still refused. The
per-component bound is the width this field as a whole once allowed, so the
bounds are a strict widening and every watermark that validated before still
validates. The recorded value is never shortened to fit. The delta plan compares
keyed tokens per named source: a shared source that moves earlier refuses the
plan, while an added or removed source is a recorded source-set change when every
shared source is still at least its prior value. Legacy anonymous multi-component
tokens treat a disappeared stamp as a source-set change rather than a regression,
so a legitimate contributing-source refresh is not refused by positional shift.
Truncating a token in a receipt would no longer name the vintage that was actually
published. Widening these bounds is a deliberate contract change made in
`tools/d1_publication_receipt.mjs`, and the receipt is built over the live
publication snapshot in the unit suite so an unexpected watermark shape fails on
the pull request rather than in the deploy.

## Budget guardrail and escalation

The guardrail is a rolling 30-day count window, not a guessed dollar model. It
reads these measured fields from retained receipts:

- rows written: `totals.observed_writes`, summed across the window;
- batches: `totals.batch_count`, summed across the window; and
- generations: non-null `generation`, counted across the window.

The current count thresholds are recorded in the policy data file:
`rows_written=100000`, `batch_count=250`, and `generation_count=50`. These are
operating guardrails for escalation, not a claim about provider pricing. When
any threshold is reached, tell the `site-owner`, pause incremental publication
with the rollback flag, preserve the receipts, and require an explicit recovery
review before resuming. The measured receipt id and window must accompany that
review; no baseline or cost estimate is invented here.

Cloudflare's final invoice is the authority for billed cost; dashboard usage
may lag and is not treated as a final invoice.
