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
5. Stop committing a dataset to Git (`git_commit=false` in `ops/first-class-refresh/r2-data-plane-datasets.json`) only when no other tracked code reads it. The scheduled refresh derives committed read models from the fresh copy, while continuous integration re-derives them from the tracked copy; once that copy stops advancing the two disagree and the refresh's own pull request fails. `rebuild-committed-read-models.mjs` and `test/first_class_refresh_committed_read_models.test.mjs` refuse a retirement while a reader exists. A retired dataset that still has readers needs those readers to fetch a release by pinned content hash first.
6. Migrate remaining high-churn `site/data/` families dataset-by-dataset; once verified in R2, stop committing their daily snapshots to Git while retaining compact golden fixtures for CI tests.

## One production writer and release groups

The warehouse refresh host is the only production-channel writer. `publish_data_release.mjs` refuses a remote production-channel operation unless `CITYSCROLL_R2_PRODUCTION_WRITER` names the writer (the warehouse refresh runner sets it; an operator running a manual promote or rollback on that host sets it themselves), and refuses to run in hosted CI. Local stores and other channels stay callable for rehearsal.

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

Staging validates each member against its source policy (schema, vintage inside the hard maximum age, every manifest-listed shard present with its declared size, no unlisted shard), requires the members' vintages to come from one run, uploads missing objects, reads every referenced object back (including ones skipped as already present) and writes the immutable descriptor last. A partial upload leaves no descriptor, and a rerun deduplicates what already landed.

Promotion reads the pointer only after the lock is held. It refuses an unstaged or partial group, a descriptor or release that fails its digest, a missing object, a schema major different from the active group, and a member observed earlier than what the channel serves now. It writes one new channel document, reads it back, checks that everything outside the group is unchanged, and only then writes the promotion receipt. If the write reports an error, the readback decides: an applied group is recognized and reported as such, an unapplied one is reported as a failure. Re-running a promote for the active group changes nothing. Every refusal leaves the pointer alone and stores a failure receipt under `receipts/<group>/`. Groups, releases and receipts are never deleted by these tools, so the previous cohort stays available for rollback and for any app artifact built against it. Promotion verifies object presence by default; `--verify-bytes` re-reads every byte.

While no group is active, the registry pass still publishes the members one by one as before. Once a group is active, the registry pass leaves its members to the group, and a lone publish or rollback of a member is refused. The refresh runner stages groups when `CITYSCROLL_R2_STAGE_GROUPS=1` and promotes only when `CITYSCROLL_R2_ACTIVATE_GROUPS=1` is also set; neither is set by default.

## Instant Rollback

Roll back a single dataset without touching any other dataset or redeploying code:

```bash
node tools/publish_data_release.mjs \
  --rollback open-notice-document-listings \
  --r2-bucket cityscroll-data \
  --channel production
```

To disable the entire R2 data plane immediately, set `DATA_PLANE_ENABLED = "false"` (falls back to Pages static assets on the next request).
