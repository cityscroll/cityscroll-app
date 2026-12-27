# R2 Data-Plane Cutover Runbook

This runbook describes the progressive, zero-downtime migration of materialized public datasets (`site/data/...`) out of Git commits into an immutable, content-addressed Cloudflare R2 data plane.

## Architecture

- **Immutable blobs:** `objects/<sha256>` (content-addressed; unchanged files upload 0 bytes).
- **Per-dataset releases:** `releases/<dataset_id>/<release_id>.json`.
- **Atomic channel pointer:** `channels/production.json` (maps each migrated `data/...` route to its immutable object and dataset release).
- **Progressive cutover:** `worker/src/lib/data_plane_origin.mjs` is wired into `worker/src/worker.mjs` and returns `null` whenever `DATA_PLANE_ENABLED !== "true"` or a requested `/data/...` path is not yet listed in `channels/production.json`, falling through cleanly to Cloudflare Pages static assets.

## Current committed state

`worker/wrangler.toml` binds `DATA_PLANE` to `cityscroll-data`, routes `cityscroll.org/data/*` to the Worker, and sets `DATA_PLANE_ENABLED` to `"true"`. A path listed in `channels/production.json` is served from R2. A path that is not listed is served by Pages. Setting `DATA_PLANE_ENABLED` to `"false"` returns every `/data/*` path to Pages on the next request. Reverting the binding change does the same after the next Worker deploy.

Steps 2 and 4 below are already present in that committed configuration. They remain as the record of how it was introduced.

## One-Time Provisioning Steps

1. Create the R2 bucket in Cloudflare:
   ```bash
   npx wrangler r2 bucket create cityscroll-data
   ```
2. Uncomment the `DATA_PLANE` R2 binding and add the `cityscroll.org/data/*` route in `worker/wrangler.toml`:
   ```toml
   routes = [
     ...
     { pattern = "cityscroll.org/data/*", zone_name = "cityscroll.org" },
   ]

   [vars]
   DATA_PLANE_ENABLED = "false"

   [[r2_buckets]]
   binding = "DATA_PLANE"
   bucket_name = "cityscroll-data"
   ```
3. Pilot with a single high-churn dataset (`open-notice-document-listings`):
   ```bash
   node tools/publish_data_release.mjs \
     --dataset open-notice-document-listings \
     --path site/data/open_notice_document_listings.json \
     --r2-bucket cityscroll-data \
     --channel production
   ```
4. Flip `DATA_PLANE_ENABLED = "true"` and verify `X-CityScroll-Data-Plane: r2` and `ETag` on `GET /data/open_notice_document_listings.json`.
5. Stop committing a dataset to Git (`git_commit=false` in `ops/first-class-refresh/r2-data-plane-datasets.json`) only when no other tracked code reads it. A member of a proved release group is the exception: both refresh rails omit its paths even when publication fails, the prior group stays active, and the Pages freshness report reads that group's vintage. The scheduled refresh derives committed read models from the fresh copy, while continuous integration re-derives them from the tracked copy; once that copy stops advancing the two disagree and the refresh's own pull request fails. `rebuild-committed-read-models.mjs` and `test/first_class_refresh_committed_read_models.test.mjs` refuse a retirement while a reader exists, unless the dataset is a member of a proved release group. A retired dataset outside such a group can use a reviewed pinned local projection for offline derivation or a verified release for a served reader. A builder that must write a committed file from one reads the published release, never a checkout copy, and writes the release id and the SHA-256 of the bytes it read into that file; the catalog lists it under `release_recording_reader_files` (the bid documents are the first case, read through `tools/lib/served_procurement_documents.mjs`). The production freshness report accepts served-only observations for contract performance evidence and open-notice document listings after verifying the R2 dataset owner and ETag against the response bytes. Missing or invalid observations fail those gates.
6. Migrate remaining high-churn `site/data/` families dataset-by-dataset; once verified in R2, stop committing their daily snapshots to Git while retaining compact golden fixtures for CI tests.

## Address index and dependent geography

The scheduled PAD workflow rebuilds the index and can open a pull request for
derived geography. The R2 address index and parcel shards are Git-retired. A
green workflow run or a merged pull request does not establish their active
release. Check the serving origin and release ID on the public manifest
separately.

For a PAD correction, capture the production Near You result before publishing.
The condo billing verifier's `baseline` mode records the PAD 26c pre-correction
manifest and exact direct resolver values. A candidate release should carry
the official address manifest and shards, parcel points and memberships built
against that index, and the dependent outputs from the same run. Rebuild in a
disposable staging workspace with the existing PAD and MapPLUTO builders and
`ops/address-index-refresh/rebuild-dependent-geography.mjs`. Run the address
and parcel builders' `--check` commands with the actual materialized
directories present.

```sh
node ops/address-index-refresh/verify-condo-billing.mjs baseline
node ops/address-index-refresh/verify-condo-billing.mjs candidate site/data/address-index
node ops/address-index-refresh/verify-condo-billing.mjs production
```

Run `production` after activation. It requires the billing revision and matches
the requested shards to the manifest by release ID, length and digest. It
checks three billing lots, a non-condo lot and an address that stays ambiguous.
Repeat the same Near You search and record the capture time and data release
with the screenshot.

Stage the dependent outputs together through the warehouse writer. The
registry currently promotes ungrouped datasets one pointer update at a time.
Keep the production pointer on the preceding release if any validation fails
or the release procedure cannot preserve a coherent set across the affected
surfaces.

Land keeps the compact membership index as a pinned offline input. The address refresh
builds and validates the full candidate in its workspace but omits generation trees and
evidence shards from its Git commit. To publish those trees, materialize the address and
parcel inputs and run the same dependent geography rebuild on the warehouse writer.
The generation release requires a complete active tree. The publisher reads the current
R2 pointer under its writer lock, uses that generation as the predecessor on a switch,
and retains its immutable routes even when a clean workspace contains only the new tree.
Roll back the generation release as a unit.

The legal-code release owns the manifest, search index and shards. Publish all three
from the same materialization. The manifest has no separate publisher, and the Pages
provision reader checks its release against the shard response.

The agency constellation consumes pinned fiscal display fields and certification
edges for exams with staffing guide documents. The legal-code citation projection
retains references used in the mandate and rule materializations. Each projection
records the SHA-256 of its source bytes. Update a pin and re-derive its committed
outputs together. Runtime readers that need the wider corpus use the R2 releases.

## One production writer and release groups

The warehouse refresh host is the only production-channel writer. `publish_data_release.mjs` refuses a remote production-channel operation unless `CITYSCROLL_R2_PRODUCTION_WRITER` names the writer (the warehouse refresh runner sets it; an operator running a manual promote or rollback on that host sets it themselves), and refuses to run in hosted CI. Local stores and other channels stay callable for rehearsal.

The `agency-relationships-data` dataset combines views emitted by the agency constellation builder and two historical views listed in `retained_paths`. The publisher carries each historical view forward from the active release of the same dataset and refuses publication if its object is unavailable. To seed an empty channel, publish all listed files together before using the registry pass. The warehouse registry pass publishes that family before datasets that depend on other builders. The apex Worker serves the release at `/agencies/<slug>/relationships-data.json` through an exact `cityscroll.org/agencies/<slug>/relationships-data.json` zone route for each enrolled view. A wildcard in the middle of a path is not a valid Workers route, and `cityscroll.org/agencies/*` is not used. Pages ships the HTML and `relationships.json` fragments. Before removing a tracked view, verify its public GET returns 200 with `X-CityScroll-Data-Plane: r2` and the expected content hash. To restore a previous view vintage after retirement, roll back `agency-relationships-data` to the previous release.

The warehouse refresh generates `procurement-evidence` and `passport-checkbook-crosswalk` for the registry pass. Procurement evidence publishing keeps the pages referenced by each preceding active agency manifest while serving the new manifest. It refuses a switch if it cannot verify and retain those pages. A Pages preview serves its own capabilities index and checks the published manifests and immutable pages at the apex. Offline checks rebuild evidence from materialized inputs and verify the committed capabilities. The PIN-family review rebuilds the crosswalk from the same procurement spine as the publisher.

Before acquiring new procurement documents, the warehouse refresh reads the active
document release once and validates its manifest and every content-addressed object
in a temporary directory. A missing or damaged prior release stops the document
refresh so reviewed shards and their section text remain published.

Every operation that writes the channel pointer (single-dataset publish and rollback, group promote and group rollback) takes an exclusive lock keyed by bucket and channel. The lock lives in a `cityscroll/r2-writer-locks` directory under the user's state directory (override with `CITYSCROLL_R2_WRITER_LOCK_DIR`; a directory inside the checkout is refused, because refresh checkouts are disposable). The owner is a live process: when it exits the lock is released, and a lock whose owner is gone is taken over. A blocked writer exits with status 75 before reading or writing any pointer and leaves staged work in place; rerun it later, or pass `--lock-wait-ms`. This is mutual exclusion on one host. The REST adapter has no compare-and-swap, so a second publishing host needs R2 S3 conditional `PutObject` or a Worker-binding conditional put before it may write the channel.

A release group is a set of datasets that must be read from one cohort. The `release_groups` section of `ops/first-class-refresh/r2-data-plane-datasets.json` declares the group's members, schema major, document identity, vintage field, the source policy (`site/data/source_contracts.json`) that bounds its age, and shard coverage. The procurement group holds `shared-procurement-read-model` and `money-award-links`.

```bash
# 1. Stage from one warehouse run. Reads no pointer; the cohort is inert until promoted.
node tools/publish_data_release.mjs --registry ops/first-class-refresh/r2-data-plane-datasets.json \
  --stage-group procurement --r2-api-bucket cityscroll-data --channel production \
  --receipt-out .artifacts/r2-group-stage-receipt.json

# 2. Activate: one channel write for every member, confirmed by readback, then a receipt.
node tools/publish_data_release.mjs --promote-group procurement --group-id <id> \
  --app-commit <sha> --r2-api-bucket cityscroll-data --channel production

# 3. Roll back the whole group (default: the group before the active one).
node tools/publish_data_release.mjs --rollback-group procurement [--to-group <id>] \
  --r2-api-bucket cityscroll-data --channel production
```

Staging validates each member against its source policy (schema, vintage inside the hard maximum age, every manifest-listed shard present with its declared size, no unlisted shard), requires the members' vintages to come from one run, uploads missing objects, reads every referenced object back (including ones skipped as already present) and writes the immutable descriptor last. A partial upload leaves no descriptor, and a rerun deduplicates what already landed. The group id covers the producer commit and the members, not the run that staged them. A later run that restages the same group keeps the published descriptor, which names the first run; the stage receipt records the later run in `run_id` and sets `already_staged`. A published descriptor that differs in any other way is refused and never rewritten.

Promotion reads the pointer only after the lock is held. It refuses an unstaged or partial group, a descriptor or release that fails its digest, a missing object, a schema major different from the active group, and a member observed earlier than what the channel serves now. It writes one new channel document, reads it back, checks that everything outside the group is unchanged, and only then writes the promotion receipt. If the write reports an error, the readback decides: an applied group is recognized and reported as such, an unapplied one is reported as a failure. Re-running a promote for the active group changes nothing. Every refusal leaves the pointer alone and stores a failure receipt under `receipts/<group>/`. Groups, releases and receipts are never deleted by these tools, so the previous cohort stays available for rollback and for any app artifact built against it. Promotion verifies object presence by default; `--verify-bytes` re-reads every byte.

While no group is active, the registry pass still publishes the members one by one as before. Once a group is active, the registry pass leaves its members to the group, and a lone publish or rollback of a member is refused. The warehouse refresh stages a group when its `stage` switch is on and promotes it only when `activate` is also on. Both switches live in `ops/first-class-refresh/release-group-switches.json` (checked by `tools/release_group_switches.mjs`), so turning a group on is a reviewed code change and needs no edit to the host's environment or launcher; staging and activation are both on in the file as shipped, so a refresh stages each cohort and promotes it, and the procurement readers are on. `CITYSCROLL_R2_STAGE_GROUPS` and `CITYSCROLL_R2_ACTIVATE_GROUPS` set to `0` or `1` still override the file for one run, which is the operator's immediate off switch. A malformed file, an undeclared group or any other override value fails the run instead of defaulting. The launcher's own second registry pass is harmless once a group is active: the registry pass leaves active members to the group.

## Reading a release group

An active group is read through one namespace, `/data/releases/procurement/`, served by the same Worker route on the apex and API hosts (`worker/src/lib/data_plane_groups.mjs`). The namespace also serves `history.json`, a bounded newest-first list of group ids this channel promoted from its own promotion receipts; the hosted refresh uses it to select the newest group whose sealed source cohort matches the checkout's pinned inputs. The namespace is off unless `DATA_PLANE_GROUP_READS` is `"true"`, and it answers only for the procurement group.

| Route | What it is |
| --- | --- |
| `head.json` | The mutable head: the active group id and its predecessor. Served with revalidation. A caller resolves it once per request or build, then names the group in every later read. |
| `<group_id>/descriptor.json` | The bounded public view of one group: schema major, derivation hash, producer commit, and for each member its release id, vintage, and every registered path with its digest and length. No run id, receipt or storage key. |
| `<group_id>/<path>` | One registered member file (for example `shared_procurement_read_model/shard-003.json`). Immutable cache headers; `x-cityscroll-data-group`, `x-cityscroll-data-sha256`, `etag`. |

An immutable read resolves only a group id of the published shape that the channel being read has promoted (it is the active group, its retained predecessor, or a promotion receipt written for that same channel names it, read rather than merely listed) and only a path the group's own releases list. Receipts of every channel share one prefix, so a group promoted only on a rehearsal channel answers 404 `group_not_promoted` on the production route; the R2 key always comes from the verified releases. The Worker re-checks the descriptor's derivation hash and each member release's digest on load, so a tampered or half-written group is a 404. A missing object answers 503, never an empty 200. A release file may not claim a route in this namespace.

Readers (`site/procurement_release_reader.mjs`) select one group per request: resolve the head once, check eligibility (supported schema major, required members, vintage inside the member's source-policy hard maximum), then read the manifest and the shard from that group's immutable URLs, checking each response names the same group and the digest and length the descriptor lists. A group that cannot answer completely hands the request to the whole previous group, never a mix; with no eligible group the caller keeps its existing behavior (the committed copy and its existing unavailable state).

| Reader | Switch | Where |
| --- | --- | --- |
| Pages procurement document | `PROCUREMENT_GROUP_READS` = `"true"` on the Pages project | reads over HTTP from the fixed apex data origin; names the group in `X-Procurement-Data-Group` |
| Contracts API (shared model read) | `PROCUREMENT_GROUP_READS` = `"true"` in `worker/wrangler.toml` | reads in process over the `DATA_PLANE` binding; names the group in `X-Procurement-Data-Group` |

### Rehearsal off the production channel

Before any production activation, run the whole sequence on a local store and a non-production channel:

```bash
node tools/rehearse_procurement_release.mjs --source-root . --scratch-dir <dir outside the checkout> \
  --channel staging --anchor-id <procurement id> --anchor-heading "<heading text>" \
  --receipt-out <receipt.json>
```

It stages the checkout's materialized procurement files as a first group, promotes it, and reads it back through the group route (every registered file, by GET, against the descriptor's digest and length), the Pages procurement document and the contracts API. It then stages a second group from a later run of the same files, promotes it, rolls the whole group back, and rolls forward again. After every step the route head, the Pages document and the contracts API must name the same group id, no committed copy may be consulted, and the only network read allowed is the contracts API's analytical projection. The tool refuses the production channel and never opens a remote store. The second group differs from the first in group id and vintage; its bytes are the first group's re-stamped, so it proves the switch, not new content.

### Activation

The procurement group is active on the production channel. The Worker route (`DATA_PLANE_GROUP_READS`), the contracts API (`PROCUREMENT_GROUP_READS` in `worker/wrangler.toml`) and the Pages procurement document (`PROCUREMENT_GROUP_READS` on the Pages project) read it. Rollback is `--rollback-group procurement` (optionally `--to-group <id>`). It changes only the group pointer.

The tracked copies of the group's files are still in Git. Setting the reader flags to `"false"` still falls back to those copies. Do not treat `DATA_PLANE_ENABLED=false` as the rollback once those tracked copies are removed. Removing them waits until a clean checkout builds and the runtime tests pass without them.

The order that reached this state:

1. Rehearse on a non-production channel, then turn on `stage` and `activate` in `release-group-switches.json`. A scheduled warehouse refresh stages, promotes and writes the receipts.
2. Deploy the Worker with `DATA_PLANE_GROUP_READS = "true"`. Read `head.json`, the descriptor and a shard back with GET and compare each digest to the descriptor.
3. Turn on `PROCUREMENT_GROUP_READS` for the Worker and for the Pages project. The Pages variable is a dashboard setting outside this repository. Confirm a procurement document and `/contracts/analysis` name the same group id.
4. Promote a second compatible group and confirm the route, the procurement document and the contracts API name it, with no deployment. Roll back with `--rollback-group` and confirm they return to the previous group.

Backing out the readers is the reverse of steps 3 and 2 while the tracked copies remain. The Git rails omit the group's paths even when a replacement publication fails; the prior group stays active and the publisher writes a failure receipt. A refresh commit that adds or modifies one of those paths, including a shard under the retired directory, is refused.

## Building from a pinned group

The production Pages build takes its procurement inputs from the group that is active when the build starts. It reads the public activation pointer once, then hydrates that concrete group before any derived step. A repository variable naming one promoted group is an override and is not required. A build that does not ask for a group, including continuous integration, keeps the committed copy. Name a group explicitly to hydrate that group instead:

```bash
node tools/build_cloudflare_pages.mjs --source-dir . --site-dir _site \
  --procurement-group <group_id|head> [--procurement-origin <url> | --procurement-store-dir <dir>]
# or: CITYSCROLL_PROCUREMENT_GROUP_ID=<group_id>
# The production Pages workflow passes the repository variable when it is set,
# and `head` when it is not. `head` resolves the activation pointer once.
```

The production build resolves the literal `head` to that concrete group id before hydration, so the input receipt records a pin. `tools/hydrate_procurement_release.mjs` accepts the named id, and still resolves `head` itself when a direct run or a local store passes it. It reads every registered file through the group route (or a local content-addressed store through the same route handler), verifies each byte against the descriptor's digest, validates the document schema, vintage against the member's source policy and shard coverage, and only then replaces the registered paths under `site/data` of the **disposable** build tree (`--disposable-tree` acknowledges that). It writes `.artifacts/procurement-release-input-receipt.json` (group id, derivation hash, producer and app commits, input digest, per-rail request counts) and the build copies the identifying fields into the generation-output receipt.

`tools/build_shared_procurement_read_model.mjs` then derives the Browse rows, the Contracts capability index, the notice-subject buckets and the digest from the hydrated model instead of rebuilding the model from the committed inputs; it re-checks the receipt's digest against the files first, so a stale receipt cannot stand in for a changed tree. Hydration never contacts a publisher. An expired, incompatible, corrupt or unreadable group is a data condition: the hydrator exits 3 with a `data_condition` receipt and the build stops; nothing is re-acquired in code CI.

The hosted refresh rails (scheduled, push and manual Pages refresh, and the hosted refresh workflow) no longer acquire the group's source or cohort: `first_class_refresh.mjs --rail hosted` skips those artifacts, and the dependent steps that would rebuild them, with `delivery_owner` recorded in the receipt. The warehouse rail still builds them. Every other family stays on the legacy list.

## Meetings cohort

The community board meeting index, meeting geography backfill, shared meeting read model, and community board budget register are served from verified per-dataset releases. They are not a release group. Their vintages are independent (a monthly budget register does not move with the daily meeting index), and the shared primary-documents builder also owns other families, so a meetings group would take those families off the hosted refresh rail.

`ops/first-class-refresh/meetings-release-pin.json` records the path, byte count, and SHA-256 of every file in the cohort, plus the release id that published it. `tools/hydrate_meetings_release.mjs` restores that pin into a disposable checkout. It prefers `GET /data/objects/<sha256>` and falls back to the channel path. The object read requires `X-CityScroll-Data-Plane: r2` and a body digest equal to the pin. The path fallback also requires the release id to start with `<dataset_id>@<release_id>`. A checkout whose files already match the pin is left in place. `--fixtures` copies the compact tree under `test/fixtures/meetings/` and does not use the network. Hosted refresh and the Pages build hydrate the pin before any step reads the trees. Pages still does not upload the cohort. The routes-focus browser checks copy the hydrated pin onto the restored site artifact, because those checks read the catalog from the directory they serve. The publication guard compares the community board meeting index to that hydrated snapshot, not to a Git blob.

The Worker serves `GET /data/objects/<sha256>` from `objects/<sha256>` when the data plane is on. A missing object is a 404. That route is what keeps a pin fetchable after the channel pointer moves to a newer release. The next publication of any of these datasets has to commit an updated pin in the same change as the derived models built from the new bytes. Until that pin moves, continuous integration keeps restoring the recorded hashes.

Offline checks that only exercise the hydrator use the compact fixtures. Every other suite hydrates the pinned release before it reads the trees.

## Contracts and awards cohort

The registered-contract projection, the acquisition spine, the awards warehouse lookup, and the payment projection are served from verified per-dataset releases. They are not a release group, and they are not members of the procurement group. Their vintages move on different days, and the builders that read them also own other families, so folding them into the procurement group would take those families off the hosted refresh rail.

`ops/first-class-refresh/contracts-awards-release-pin.json` records the path, byte count, and SHA-256 of every file, plus a release id. `tools/hydrate_contracts_awards_release.mjs` restores that pin into a disposable checkout. It prefers `GET /data/objects/<sha256>` and falls back to the channel path. The object read requires `X-CityScroll-Data-Plane: r2` and a body digest equal to the pin. The path fallback also requires the release id to start with `<dataset_id>@<release_id>`. A checkout whose files already match the pin is left in place. `--fixtures` copies the compact tree under `test/fixtures/contracts-awards/` and does not use the network. The spine and awards rows have an owning builder, `tools/refresh_procurement_input_pins.mjs`. The producer observes a new spine and new awards on every run and seals their digests in the procurement group, so both producer rails run the builder between staging and promotion: `--propose` publishes the sealed bytes as immutable releases and writes their rows, and `--check` exits non-zero, before any pointer moves, unless the pin rows and the committed MTA file name exactly the sealed cohort. The Git delivery tail runs `--adopt` to carry the advanced rows into its pull request before it restores the pinned bytes and rebuilds the committed read models, and it keeps the prior pin when the producer's pin does not reproduce its own model. Do not edit these rows by hand. Hosted refresh and the Pages build hydrate the pin after the meetings pin and before the procurement group. The shared procurement read model is built from these files, so continuous integration, the site build, and the functional site prep restore the pin before that read model is hashed or rebuilt. Pages does not upload the cohort. The routes-focus browser checks copy the hydrated pin onto the restored site artifact.

For the registered-contract projection, the acquisition spine, and the awards lookup, the pin is the reviewed checkout that is still fetchable at `/data/objects/<sha256>` after the channel moved to a newer release. Those release ids are `objects-<digest>` because the original publication timestamp is not recoverable from the object route, and storing the current channel id next to the older bytes would be false. The channel fallback therefore fails closed for those three, which is the intended result: the object route is the pin. The payment projection is the current channel release. A newer checkout of that file was never stored as an object, so the pin is the release the data plane still serves.

The Worker serves `GET /data/objects/<sha256>` from `objects/<sha256>` when the data plane is on. A missing object is a 404. That route is what keeps a pin fetchable after the channel pointer moves. The next publication of any of these datasets has to commit an updated pin in the same change as the derived models built from the new bytes. Until that pin moves, continuous integration keeps restoring the recorded hashes. Freshness for the registered-contract projection, the payment projection, and the awards lookup reads the served release, not the checkout copy. The acquisition spine is a build input and has no freshness gate.

Offline checks that only exercise the hydrator use the compact fixtures. Every other suite hydrates the pinned release before it reads the trees.

## Organization, entity, and geography cohort

The certified-business directory, entity-intelligence lookup, district activity, committee graph, agency obligations, and ZAP tax-lot lookup are served from verified per-dataset releases. They are not a release group. Their vintages move on different days, and the builders that read them also own other families, so a single group would take those families off the hosted refresh rail.

`ops/first-class-refresh/org-entity-geo-release-pin.json` records the path, byte count, and SHA-256 of every file, plus a release id. `tools/hydrate_org_entity_geo_release.mjs` restores that pin into a disposable checkout. It prefers `GET /data/objects/<sha256>` and falls back to the channel path. The object read requires `X-CityScroll-Data-Plane: r2` and a body digest equal to the pin. The path fallback also requires the release id to start with `<dataset_id>@<release_id>`. A checkout whose files already match the pin is left in place. `--fixtures` copies the compact tree under `test/fixtures/org-entity-geo/` and does not use the network. Hosted refresh and the Pages build hydrate the pin after the contracts pin and before geography or the procurement group. Pages does not upload the cohort. Near-you, land, and routes-focus browser checks copy the hydrated pin onto the restored site artifact.

District activity, the committee graph, and agency obligations are the current channel releases: the served bytes match the pin. The certified-business directory and the entity-intelligence lookup are still fetchable at `/data/objects/<sha256>` after the channel moved to a newer release. Those release ids are `objects-` plus the first 12 hex digits of the SHA-256 of the pinned file list (`<sha256> <bytes> <path>` lines), because the original publication timestamp is not on the object route and storing the current channel id next to the older bytes would be false. The channel fallback therefore fails closed for those two. The ZAP tax-lot lookup’s previous object is no longer stored. Its pin is the release the data plane still serves (`20261210T122219Z-a5da46201315`); that body differs from the last Git blob only in `materialized_at`.

The Worker serves `GET /data/objects/<sha256>` from `objects/<sha256>` when the data plane is on. A missing object is a 404. Freshness for the certified-business directory, the committee graph, agency obligations, and the ZAP lookup reads the served release, not the checkout copy. District activity and entity intelligence are build inputs and have no freshness gate.

Offline checks that only exercise the hydrator use the compact fixtures. Every other suite hydrates the pinned release before it reads the trees.

## Lookup tail

Materialized lookups of at least 500 KB, high-churn lookups of at least 100 KB, the exam-source JSON materializations of at least 20 KB, and the notice subject buckets are served from verified per-dataset releases. They are not a release group. Their vintages move on different days, and the builders that read them also own other families.

Geography crosswalks, procurement code tables, source inventories and capture receipts, exam fixtures and the interest-area taxonomy, other small static contracts, and `site/data/neighborhood_gazetteer.json` stay in Git. The gazetteer is also pinned by the product companion and is not removed here.

`ops/first-class-refresh/lookup-tail-release-pin.json` records the path, byte count, and SHA-256 of every file, plus a release id. `tools/hydrate_lookup_tail_release.mjs` restores that pin into a disposable checkout. It prefers `GET /data/objects/<sha256>` and falls back to the channel path. The object read requires `X-CityScroll-Data-Plane: r2` and a body digest equal to the pin. The path fallback also requires the release id to start with `<dataset_id>@<release_id>`. A checkout whose files already match the pin is left in place. `--fixtures` copies the compact tree under `test/fixtures/lookup-tail/` and does not use the network. Hosted refresh and the Pages build hydrate the pin after the organization, entity, and geography pin and before geography or the land catalog. Pages does not upload the cohort. Browser checks that read the served site copy the hydrated pin onto that directory.

The pin is the channel release published from the reviewed checkout. Freshness for the first-class artifacts in the cohort reads the served release, not the checkout copy. A hosted refresh that has hydrated a procurement group authenticates notice-subject buckets against that group's derivation, because the refresh replaces those buckets from the group before publication. Every other lookup-tail file stays on its pinned digest. A Pages build from the committed inputs rewrites the same buckets in its shared procurement read model step, so its hydration runs with `--keep-generated .artifacts/procurement-read-model-check.json` and leaves in place a bucket whose bytes match that check receipt. This lets a cached read model pass the receipt check instead of being rebuilt. A bucket the receipt does not list, or whose bytes differ from it, is replaced by the pinned release as before.

Offline checks that only exercise the hydrator use the compact fixtures. Every other suite hydrates the pinned release before it reads the trees.

## Instant Rollback

Roll back the procurement group with `--rollback-group procurement`. The command below is for a dataset that is not a member of an active group. A lone rollback of a group member is refused.

Roll back a single dataset without touching any other dataset or redeploying code:

```bash
node tools/publish_data_release.mjs \
  --rollback open-notice-document-listings \
  --r2-bucket cityscroll-data \
  --channel production
```

To disable the entire R2 data plane immediately, set `DATA_PLANE_ENABLED = "false"` (falls back to Pages static assets on the next request).
