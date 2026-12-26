# Worker cost controls

CityScroll treats infrastructure cost as a vector of independently measured
meters. A release cannot call a D1 reduction a saving when the equivalent
workload increases Worker invocation CPU, KV reads or writes, stored bytes, or
the cost of collecting the evidence.

## Route read-model publication

`tools/worker_route_publication.mjs` owns route-data publication. Route slices
are immutable and addressed by a hash of their own payload. The publisher reads
one completed-state record, omits keys already referenced by the active or
rollback manifests, publishes every new payload, publishes the Near You and
meeting manifests independently, and advances state last. An identical build
therefore performs no route-key or manifest puts.

Workers KV is eventually consistent and does not provide a multi-key manifest
transaction. A delayed slice remains an explicit unavailable section in the
reader while other valid sections continue to load. Failures before the state
write is issued leave the completed-state record unchanged. If the state write
was issued but unacknowledged, its final state is unknown; a safe retry
re-reads completed state before deciding whether publication is still needed.
Publication receipts keep planned operations separate from operations actually
attempted and confirmed, including provider calls that fail.
Confirmed counts are provider-acknowledged lower bounds, not provider or billed
totals. Each receipt also reports how many immutable keys the active and rollback
generations reference, how many are rollback-only, and how many the prior rollback
generation referenced that neither current generation does. Those counts are an
observation for churn review; publication lists no keys and deletes none.
The deployment workflow still attempts the independent Worker code deployment
before reporting a route-data publication failure.

## Provider-native invocation profiles

`tools/lib/worker_cost_control.mjs` defines the bounded, sanitized profile.
Retained CPU must come from the native Wrangler-tail `cpuTime` field or the
Workers Observability telemetry `$workers.cpuTimeMs` field. Wall time, startup
time, and JavaScript elapsed timers are not accepted as invocation CPU.
Every retained sample keeps its own revision, source field, provider condition,
operation counts, and error count. Release-level CPU, KV, D1, stored-byte, and
error totals must equal the sums of those samples; an independent top-level
meter cannot override contradictory provider evidence.
The profile also retains and hashes a structured Cloudflare deployment-binding
receipt. The validator requires that receipt to identify the Cloudflare Versions
API and production health as its sources, recomputes its digest from canonical
contents, and requires every sample to match its declared provider version and
revision. Pure evaluator calls prove matching and internal consistency only;
they do not authenticate a caller-supplied receipt. Authentication belongs to
the command boundary that acquires provider state and health itself.

HTTP and collector-overhead cohorts require the exact owned probe header, URL,
and method. Native scheduled cohorts instead require the provider event type,
configured cron, exact scheduled timestamp, provider request ID, and structured
instrumentation metadata matching an independently supplied run marker and
workload digest. Native queue cohorts require the provider queue trigger,
request ID, run marker, workload digest, and a bounded fingerprint derived from
the actual provider message IDs, timestamps, attempts, and body structure. The
Worker emits only that one-way fingerprint, never the message IDs or bodies,
within the configured at-most-30-minute queue window. Acquisition independently
recomputes that fingerprint from authenticated provider batch evidence before
accepting the Worker receipt. Native binding operations are counted in memory and emitted in the same
final structured receipt after the handler and its `waitUntil` work finish;
acquisition callers cannot supply replacement operation totals. An HTTP
rehearsal, arbitrary log text, cross-run fingerprint, wrong trigger, or
mismatched provider version is rejected. No resident-delivering cron or queue
job is run merely to complete a profile; absent native evidence remains
unknown.

Account and cron aggregate profiles may use a distinct measurement period of up
to 24 hours and 10,000 events. Each live collector and live-tail session is
limited to 30 minutes (1,800 seconds). Each scheduled cohort has its own exact
timestamp and at-most-30-minute acceptance window within that day, allowing one
immutable version to observe the existing 08:00, 10:00, and 13:00 UTC triggers
without firing them artificially. The retained shape omits URLs, query strings,
headers, bodies, credentials, account identifiers, and resident identifiers.
Missing cohorts remain `unknown`; they never become zero-valued samples.
Attempted and confirmed operations are kept separate, and collector overhead is
a required cohort. Every retained profile carries an explicit `traffic_mix`
label.

`tools/worker_cost_acquisition.mjs profile` owns live acquisition. It reads
credentials only from the environment or a mode-0600 file, authenticates
deployment/version state and version-specific health, executes the fixed owned
HTTP workloads with an exact Worker-version override, and opens a short-lived
Workers Observability live tail before the workload begins. The telemetry token
is separate from the existing authenticated Wrangler deployment session and is
never reused for deployment reads. Retained Logs and Traces remain disabled.
Each live-tail session sends an authenticated heartbeat for the exact Worker
before acquisition and every 15 seconds while open; heartbeat or socket failure
aborts the collection, and shutdown cancels the heartbeat. This maintains
session eligibility only. Missing live events leave the affected evidence
incomplete. Missing cold-start metadata leaves isolate state unknown without
blocking route-level attribution cohorts.
Multiple collection windows may cover the natural cron schedule, but every
future live tail opens at its declared window start rather than spending its
collection timeout waiting. Every individual live tail is limited to 30 minutes
and the combined collectors accept at most 10,000 events. Aggregate profile
`max_seconds` remains 86,400 so multi-window cron provenance is not weakened;
the live enabled observability settings window separately hard-caps at 1,800
seconds. Raw provider events stay in memory; only sanitized samples are
returned. Missing access, native events, or provider batch messages yields a
partial result rather than a zero or complete profile. Missing `$metadata.coldStart`
metadata stays unknown. When `$metadata.coldStart` is present as 0 or 1 it stays
`unverified-raw` under semantics `unverified-provider-flag` and never becomes a
semantic cold/warm acceptance by itself.

The fixed attribution profile covers health, unknown-route, events, full RUM,
search, Near You, Browse, ZAP BBL, ZAP project, and Doing Business requests;
all four configured cron windows, including the 12:00 UTC PASSPort window;
the queue; and collector overhead. A new profile is incomplete while the
noon sample is missing. That missing sample stays `unknown` and is not stored
as zero. One native-probe credential still accepts at most three scheduled
windows, so noon evidence is collected through a separate bounded window
rather than by adding a fourth window to an existing credential. The admin
scheduled-replay allowlist is unchanged and does not gain the PASSPort cron.
Provider
`$metadata.coldStart` is an optional numeric field whose 0/1 meaning is
unverified on this account. Missing or unverified values stay unknown and never
become warm, cold, zero CPU, or a semantic `cold_start` true/false. Optional
warehouse cohorts are keyed only by the raw provider flag value
(`:cold_start_flag_raw=0` / `:cold_start_flag_raw=1`) with semantics
`unverified-provider-flag`. They are never named, labeled, or validated as cold
or warm, and never set `cold_start` true/false. Contracts that require semantic
cold/warm stay UNKNOWN. Request order, wall time, and startup time never invent
isolate class.

A bounded observability settings window uses the beta Worker settings API. The
harness captures the effective baseline first, then starts a supervised
restorer process from durable copies under
`~/.local/state/cityscroll-cost-control/observability-restorer/` (so controller
death and disposal of the source checkout cannot strand an armed window). Before any PATCH the
mutator requires an fsynced readiness handshake with that live restorer
(matching `window_id`, `restorer_id`, pid, and fresh heartbeat). Write-ahead
intended before/after digests are fsynced under the shared window lock before
PATCH; the mutator and restorer serialize lifecycle updates through the same
lock and reject stale or closed window identities. Privacy arming keeps
observability, logs, and traces disabled (`persist=false`,
`redact_query_string=true`, empty destinations) and proves every privacy field
by an explicit typed acknowledgement of the RAW provider GET before any enable
(normalized omit-defaults are never accepted as proof). Expired captured windows
refuse arm/enable before any PATCH; restore of already owned expired state
remains allowed. Ownership is confirmed only after the RAW GET matches the
write-ahead after-digest. The issued flag is fsynced into the window store
before `patchObservability` is dispatched so a hang or crash during PATCH cannot
leave `dispatched=true` with `issued=false`. Mutation control is window-owned
read-modify-write: the Cloudflare beta Worker PATCH has no documented
conditional update for observability settings, so this path never claims
immunity to foreign concurrent writers. A healthy owned privacy-armed or
enabled window stays active until its deadline, an explicit cancel, or a
controller-death receipt bound to that window_id and restorer_id (stale death
receipts from older windows are ignored); ownership alone does not trigger
restore. Pending intents are reconciled by GET: pending-after confirms
ownership; pending-before wins over owned when digests coincide so a confirmed
privacy-arm can take the next enable transition; an issued-but-unacknowledged
intent whose GET still shows the prestate is retained as UNKNOWN (a prestate
GET does not prove the PATCH never applied); unissued or explicitly rejected
intents may clear.
The restorer restores the captured baseline on expiry, bound controller death,
or cancel (including unacknowledged applied mutations after the deadline), and
refuses if settings changed outside the owned window. Install with
`tools/install_observability_settings_restorer.sh`; the kill switch is
`observability-restorer.off` beside the durable state root. Settings CLI
statuses `ok` / `captured` / `privacy-armed` / `enabled` / `restored` /
`already-restored` exit 0; blocked or unknown exit nonzero so a failure never
triggers a blind PATCH retry.

The harness also speaks the script-level `/script-settings` JSON writer (the same
endpoint Wrangler uses for non-versioned observability). Script-override `null`
is preserved exactly and never normalized into invented defaults; restoration of
that layer PATCHes `observability: null` and proves both the script-override view
and the effective Worker view. Exact-layer windows select dual-view transport from
the window's `script_layer` restore mode (or an explicit
`CITYSCROLL_OBSERVABILITY_RESTORER_TRANSPORT=dual-view-script-settings+beta`);
the restorer refuses a silent beta-only fallback when exact-layer capability is
required. Exact-layer restore matches baseline, owned, and pending identities on
both the script override and the effective view, and refuses a foreign override
or effective state without PATCH. A live privacy-armed enable/collect window still
requires the provider to retain privacy fields while observability stays
disabled. When that stickiness cannot be proved on either write path, the live
window stays unavailable and the related route, cron, queue, coldStart-flag-raw,
and collector CPU samples remain `unknown` rather than fabricated. Account-level or
version-level aggregates that do not need the live window may still be retained
separately with their own provenance.

## Warehouse experiment and release gate

The fixed warehouse experiment compares the current static ZAP BBL, ZAP
project, and Doing Business lookups with the route-scoped candidate under the
same inputs and workload. Each valid lookup plus the unrelated health and
browse controls uses a fixed per-cohort sample minimum. Raw
`cold_start_flag_raw=0|1` partitions are required only when the acquired
source documents and carries a numeric flag (Observability `$metadata.coldStart`).
Tail TraceItem has no cold-start indicator, so Tail-backed runs partition by
route only and keep `cold_start_flag_raw` UNKNOWN/absent — never inventing 0,
wall-time, order, or cache proxies. Joins, provenance, miss
behavior, freshness, and cohort sizes must match. The candidate is retained
only when no CPU, KV, D1, storage, Queue, Analytics Engine, collector, or error
meter regresses and at least one meter improves; otherwise the baseline stays
active. The experiment records an operational retention recommendation, never a
financial-savings claim. Named tip fixtures cover a controlled route-scoped
candidate, harness-level rollback after a retained tip regresses (bound chain
original baseline a → retained tip b → rollback to a, with baseline/candidate
revision and provider evidence identity recorded on each experiment decision), isolate-reuse hits as
distinct from index-cold resets, and experiment reports that keep startup time
UNKNOWN and separate from provider-native invocation CPU. Materialization keys
are on the closed retained-key allowlist with fixed kind domains and
canonical-only HTTP route cohorts in `routes`. Those fixtures are never
production ticks, and enforcement stays inactive until the release gate
prerequisites land.

The route-scoped Worker lookup module lives in
`worker/src/lib/warehouse_route_scoped_shards.mjs`. It loads one immutable KV
shard per lookup route (`zap-bbl`, `zap-project`, `doing-business`) on demand
and caches it per isolate. Real warehouse lookup callers
(`worker/src/zap_outcomes.mjs`, `worker/src/vendor_profile.mjs`,
`worker/src/land_projects.mjs`) call `resolveWarehouseRouteScopedLookup` and use
the returned shard materialization when `WAREHOUSE_ROUTE_SCOPED_SHARDS=enabled`;
otherwise they fall back to the static JSON baseline. Production deploys key
each shard by the 64-hex SHA-256 of its canonical materialization payload
(`warehouse:route-scoped:v1:{route}:sha256:{64-hex}`) and pass the three digests
via deploy-time `--var` bindings (`WAREHOUSE_SHARD_SHA256_ZAP_BBL`,
`WAREHOUSE_SHARD_SHA256_ZAP_PROJECT`, `WAREHOUSE_SHARD_SHA256_DOING_BUSINESS`),
while keeping `deployed_revision` inside each shard document for provenance and
retaining legacy 40-hex `GIT_COMMIT_SHA` revision-key lookup compatibility.
Missing or invalid identity aborts to retain-baseline and never invents an
identity. Production Worker deploys enable `WAREHOUSE_ROUTE_SCOPED_SHARDS=enabled`
via `--var` once all three shards are confirmed present (unrelated to
`WORKER_COST_ENFORCEMENT`, which stays inactive), with the static JSON imports
kept as the flag-off, kill-switch, and abort-retain-baseline fallback. Every
resolution emits a structured `warehouse_route_scoped:` diagnostic log
(`event: "warehouse-route-scoped-lookup"`, `route`, `path`, `status`, `reason`,
`cache_state`, `key_mode`, `kv_reads`) so requests served from shards and
requests served from the baseline remain distinguishable without adding public
response fields. Health and browse stay control cohorts and never own warehouse
shards. A controlled cache-reset / isolate-reuse rehearsal
(`planWarehouseCacheResetReuseRehearsal` /
`validateWarehouseCacheResetReuseRehearsal`) labels samples only as
`index-cold-reset` or `isolate-reuse-hit` — never semantic cold/warm or
`startup_time_ms`. Absent, failed, or invalid shards abort to retain-baseline;
KV read failures stay distinct from absent keys (`failed` / `kv-read-error` vs
`absent`). Rollback identity after a retained tip regresses reuses
`planWarehouseRollback` via `planWarehouseRouteScopedRollbackOrAbort`. This is a
safe planned rehearsal, not induced harm, and never claims shipped savings.

**Footprint honesty.** The shard module itself does not statically import any
`warehouse_lookup.json` payload. Enabling `WAREHOUSE_ROUTE_SCOPED_SHARDS` on
deploy does **not** drop those static JSON files from the overall Worker
dependency path: the three baseline lookup modules remain imported for flag-off,
kill-switch, and abort-retain-baseline fallback, so the Worker still constructs
those indexes on the modules that import them. No bundle-size or cold-start
saving is claimed while those baseline imports remain.

**Scheduled serving observation.** A daily job in
`.github/workflows/reliability-watchdogs.yml`
(`route-scoped-lookup-serving`, 07:52 UTC) runs the read-only check in
`tools/check_route_scoped_lookup_serving.mjs`: it reads the public `/health`
deployed revision, validates the last successful deploy's retained shard
ensure receipt against that revision, and captures one bounded
`wrangler tail` window of the Worker's own `warehouse_route_scoped:`
diagnostics while probing the public lookup routes (one `zap-outcomes` read
resolves both `zap-project` and `zap-bbl`). The window overlaps the 08:00 UTC
cron block whose vendor-profile step is the only resolver of the
`doing-business` lookup; a window that misses it records that route
`not_observed` rather than claiming coverage, and a window with no
diagnostics at all reports `no-diagnostics-observed`, never a clean pass.
Any `static-baseline` or `abort-retain-baseline` diagnostic, a deploy-evidence
mismatch, or a probe that yields no diagnostic for a route it always triggers
is a finding delivered through the existing owner-alert rail. The retained
receipts (`route-scoped-lookup-serving-<run>` artifacts) are the
credential-free serving record; removing the bundled baseline imports waits on
that record showing shard serving with no baseline fallback.

### Route-scoped shard publication

`tools/lib/warehouse_route_scoped_publication.mjs`,
`tools/warehouse_route_scoped_deploy.mjs`, and
`tools/warehouse_route_scoped_publication.mjs` own both deploy-time
content-addressed shard publication (`deploy-ensure` / `deploy-cleanup`) and the
manual revision-keyed workflow.

- **Automatic deploy path (`.github/workflows/deploy-worker.yml`).** Before
  `wrangler deploy`, the deploy job runs `deploy-ensure` with the existing
  `CLOUDFLARE_API_TOKEN` secret, intent/ledger rules, and pre-write GET checks.
  Each shard is keyed by the SHA-256 of its canonical materialization payload
  (`warehouse:route-scoped:v1:{route}:sha256:{64-hex}`), checked against the
  25 MiB KV value ceiling, and written only when absent; deploys whose lookup
  payloads have not changed perform zero KV writes. Only when all three digests
  are confirmed present (reused or newly published) does `Deploy` pass
  `--var WAREHOUSE_ROUTE_SCOPED_SHARDS:enabled` and the three
  `--var WAREHOUSE_SHARD_SHA256_*` bindings. If shard confirmation fails or the
  single documented repository variable kill switch
  `WAREHOUSE_ROUTE_SCOPED_SHARDS_DISABLED=true` is set, the deploy still
  proceeds with `--var WAREHOUSE_ROUTE_SCOPED_SHARDS:disabled` and emits a
  workflow warning — never blocking deploys and never enabling unconfirmed
  shards. After a successful deploy, `deploy-cleanup` updates the small
  `warehouse:route-scoped:v1:deploy-state` record only when a digest rotates and
  deletes superseded owned shards under the exact-value rule while never
  deleting active or retained rollback digests (unchanged deploys perform zero
  writes and zero deletes).
- **Manual workflow (`.github/workflows/warehouse-route-scoped-publication.yml`).**
  Remains `workflow_dispatch`-only for `dry-run`, `dry-run-readback`,
  `preflight-readonly`, `publish`, and `cleanup`. Its manual `publish` and
  `cleanup` paths keep the confirmation phrase (`GO-cc06-A1-publish EXECUTE` /
  `GO-cc06-A1-cleanup EXECUTE`) and one-time `C6-<8hex>` execute code.

1. **Owner.** The publisher builds one immutable shard document per lookup route
   from the same materialization the baseline JSON currently embeds, using
   `buildWarehouseRouteScopedShardDocument` with `deployed_revision =
   GIT_COMMIT_SHA`. Ownership uses an issue-before-ack ledger
   (`null → issued → acked | unknown`) with durable recovery on disk, matching
   the binding-ledger honesty rules.
2. **Durable intent before first put.** Publish writes a
   `cityscroll.warehouse_route_scoped_publish_intent.v1` artifact (revision,
   exact keys, exact values/digests) then runs real pre-write GETs for every
   target key. Any pre-existing value (including one identical to the planned
   body) or an unknown/failed GET aborts with zero PUTs. The intent records
   that baseline absence proof and uploads as `cc06-route-scoped-intent`
   before any `kv key put`. Per-key issued markers are written durably only
   immediately before each PUT (`purpose=publish` + unique `attempt_id`).
   Planned, possibly-issued (`unknown`), and acknowledged stay distinct; never
   invent timestamps for never-issued keys. A checkpoint without a put receipt
   is possibly-issued UNKNOWN (the provider may have applied the PUT before the
   process died); it is not proof the PUT was never sent. Baseline GETs confirm
   only observed present/absent responses; timeouts and errors stay UNKNOWN. A
   failure receipt reports an acknowledged lower bound of 0 with outcome
   UNKNOWN rather than claiming `provider_writes: 0` as fact. The final ACK
   receipt / ledger uploads separately (`if: always()`). Cleanup owns only
   publish attempts with per-key issued markers (ledger or intent); dry-run /
   prepare / never-issued intents are refused. Download prior ownership by
   `intent_run_id` using `actions/download-artifact@v4` with `run-id` plus
   `github-token` (`permissions: actions: read`).
3. **Keys.** Write only
   `warehouse:route-scoped:v1:{zap-bbl|zap-project|doing-business}:sha256:{64-hex}`
   (deploy-time content-addressed path, plus the small
   `warehouse:route-scoped:v1:deploy-state` retention pointer updated only when
   a payload digest changes) or
   `warehouse:route-scoped:v1:{zap-bbl|zap-project|doing-business}:{40-hex}`
   (manual revision-keyed path) into the existing `ALERT_STATE` binding. No
   whole-KV warehouse blob; health and browse never receive shards.
4. **Bounds.** At most three shard puts per payload refresh (zero shard puts on
   unchanged deploys under SHA-256 content-addressed keys). Payload is the route
   materialization only, guarded against KV's 25 MiB value limit. Refuse publish
   when revision is missing/invalid. No runtime SODA fill-in for shard bodies.
   Receipts keep planned, attempted, and confirmed KV op counts separate.
5. **Activation.** On ordinary Worker deploys, `.github/workflows/deploy-worker.yml`
   sets `WAREHOUSE_ROUTE_SCOPED_SHARDS=enabled` and the three
   `WAREHOUSE_SHARD_SHA256_*` bindings via `wrangler deploy --var` only after
   `deploy-ensure` confirms all three shards present and only when
   `vars.WAREHOUSE_ROUTE_SCOPED_SHARDS_DISABLED` is unset. The manual workflow
   still does not enable the flag by itself. Live A1/A3 measurement still needs
   its own GO.
6. **Cleanup.** Exact-value only: delete a key only when the live value equals
   the intent-/ledger-owned value. Foreign values abort as `leave-foreign`.
   Never delete the active serving revision or the retained rollback revision.
   Fixtures and tip harness keys never become production ticks.
7. **Cross-run proof.** Before any live publish GO, prove intent handoff with a
   no-KV dry-run dispatch, then a dry-run-readback dispatch that loads the prior
   run's intent artifact by `intent_run_id`. Offline fixtures cover failure
   before ACK, cancellation, and recovery with no final ledger artifact.
8. **Enforcement.** `WORKER_COST_ENFORCEMENT` stays inactive. A1 (live controlled
   materialization plus health/browse controls) and A3 (live rollback / isolate
   reuse) remain open until an explicit GO. Never overlap a frozen measurement
   window.

`tools/worker_cost_acquisition.mjs warehouse` owns the matched live run and
selects cohorts from the acquired source's documented cold-start capability.
The permitted Tail TraceItem source is flag-less: both arms use the five base
routes with `cold_start_flag_raw` UNKNOWN/absent and never default
`carries_numeric_raw` to true. Raw `cold_start_flag_raw=0/1` partitions are
collected only when the source documents and carries numeric
`$metadata.coldStart`. The runner calls the evaluator only after both
authenticated versions have the capability-selected 100-sample cohorts,
correctness/freshness/miss digests, and the complete CPU, collector, KV, D1,
storage, Queue, and Analytics Engine vector. Bounded concurrent attempts stay
inside the same 30-minute and 10,000-event ceiling. The collector-overhead
cohort oversamples adaptively: it attempts until the required retained count
is visible in the live-tail buffer, bounded by leftover room under the
10,000-event ceiling after the required retained base-route samples. The
adaptive path requires that live buffer and blocks when it is unavailable.
Perfect retention early-stops at exactly the retained count; low wrangler-tail
retention continues within that leftover budget and still fails incomplete
when the budget cannot retain enough samples. Owned HTTP probes on each arm
target the arm's exact `deployment.receipt.cloudflare_version.id` through the
`Cloudflare-Workers-Version-Overrides` request header; matching also requires
`scriptVersion.id` equality. Candidate-arm samples therefore do not depend on
the staged 5 percent traffic split. For a flag-capable source
the runner retains exactly 100 invocations whose provider metadata carries raw
flag `1` and 100 whose metadata carries raw flag `0` for each identical input
digest; those raw buckets stay `unverified-provider-flag` and do not prove
semantic cold or warm execution. If either required population is unavailable,
the run is incomplete; it never relabels an invocation or forces a deployment
to create a flag-raw sample. Cancellation reaches every in-flight workload
request and prevents new attempts from being scheduled.
Correctness, join, provenance, miss, and freshness digests are derived from each
version's observed child responses and structured receipts; measurement-plan
assertions cannot substitute for observed results.
Both warehouse runs must also match independently acquired deployment bindings;
the receipts embedded in the runs cannot authenticate themselves. The warehouse
command reads authenticated deployment status and version metadata itself, then
queries production health with exact version overrides for the untagged rollback
baseline and tagged candidate in the bounded split. Caller-supplied trusted
deployment JSON is rejected.

The all-meter gate applies the same tariff-free, per-meter ratchet to an
equivalent numeric workload, including D1 reads and writes as independent
meters. The pre-control baseline may retain the old publication and RUM write
counts; the candidate must demonstrate zero-write unchanged route publication
and at most three KV puts for a sixteen-observation RUM batch. Both sides require
ordered actual-production windows, distinct deployed revisions, complete
provider-native profiles, and the existing D1 delta control under its own
authority. Provider prices and account bills are not CI inputs. Gate tests also
name fresh-baseline ordering, rejected warehouse experiments that must not
broaden regression budgets, and forbid account identifiers, bill values,
resident identifiers, and private session-cache fields in retained receipts.
Retained receipts use a closed-schema key allowlist at every nesting level, so
camelCase and kebab-case variants such as `accountId`, `sessionId`, and
`residentId` are rejected the same way as snake_case.
Controlled fixture evidence never authenticates as a production tick;
`WORKER_COST_ENFORCEMENT` stays inactive until deliberately enabled.
Normalization is population-bound: native CPU uses the non-collector samples,
collector CPU uses the collector cohort, and operation and error meters use
every sample carrying their explicit evidence. Baseline and candidate
populations must match for each meter. Each receipt's `workload_count` must also
equal the full number of retained provider samples, so an independently
supplied divisor cannot make a regressed total look neutral.

The Worker release workflow has an explicit phased-activation boundary. While
the `WORKER_COST_ENFORCEMENT` repository variable is absent or differs from the
literal `enabled`, ordinary main and manual Worker deployments retain their
direct deploy behavior and report all-meter protection as incomplete. This
inactive state does not claim the pending CPU optimization is measured or
protected. Current production observation records 17 KV reads and 18 KV writes
for each sixteen-observation RUM batch; that baseline does not relax the
candidate's three-put release threshold. Once deliberately enabled, missing or
mismatched evidence fails closed and the workflow uses the two-phase promotion
path below.

An explicit
`workflow_dispatch` `stage` request uploads the exact revision as a tagged
Worker Version and assigns it 5 percent of HTTP traffic while retaining the
current version at 95 percent as the rollback identity. Staging never runs the
D1 or KV publication path, trigger updates, or scheduled and queue sampling.
Pushes and ordinary manual promotions never stage a revision automatically.
Immediately before either traffic mutation, the workflow re-reads authenticated
deployment status and version metadata and compares candidate and rollback IDs
with the initial plan. An intervening provider change fails closed; an exact
already-staged or already-promoted state is the only no-op retry.

The activated promotion path fails closed before it mutates production by
evaluating the sanitized JSON receipts in the `WORKER_COST_BASELINE_EVIDENCE`
and `WORKER_COST_CANDIDATE_EVIDENCE` repository variables. The workflow obtains
the active deployment and tagged versions through authenticated Wrangler JSON,
rejects any unrelated or ambiguous split, and targets both the live 95 percent
rollback version and staged candidate with provider version overrides. The
configured baseline must match the rollback's exact provider version and
production-health revision, so historical unrelated evidence cannot authorize
replacing the current baseline. The ordinary production health response is not
required to select either cohort.
The evidence-embedded bindings must byte-match those independently supplied
receipts and their canonical SHA-256 digests. Candidate health must name the
exact commit, every retained cohort sample must name the exact staged provider
version, and every meter must pass. Promotion moves that same immutable version
to 100 percent, with an already-promoted exact version accepted only as a safe
retry. A caller-authored checksum, an untagged version, or a mixed unrelated
rollout cannot authorize release.

The current provider references are the [Workers Observability telemetry query
API](https://developers.cloudflare.com/api/resources/workers/subresources/observability/subresources/telemetry/methods/query/),
[real-time logs](https://developers.cloudflare.com/workers/observability/logs/real-time-logs/),
and [Workers KV consistency model](https://developers.cloudflare.com/kv/concepts/how-kv-works/).
