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

## Instant Rollback

Roll back a single dataset without touching any other dataset or redeploying code:

```bash
node tools/publish_data_release.mjs \
  --rollback open-notice-document-listings \
  --r2-bucket cityscroll-data \
  --channel production
```

To disable the entire R2 data plane immediately, set `DATA_PLANE_ENABLED = "false"` (falls back to Pages static assets on the next request).
