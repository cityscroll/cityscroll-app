#!/usr/bin/env bash
set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_ROOT"

# Readiness before work. The builder below reads tracked read models, and the
# copy step after it cannot fail on an absent one — it copies whatever the tree
# holds — so a checkout missing a read model would serve a smaller site and the
# browser checks would time out on rows that were never going to render. Assert
# the declared corpus first, so a provisioning gap is reported as one instead of
# arriving later disguised as an empty Browse result.
node tools/verify_functional_corpus.mjs --check \
  ${CROL_FUNCTIONAL_CORPUS_RECEIPT:+--receipt-out "${CROL_FUNCTIONAL_CORPUS_RECEIPT}"}

# The shared procurement read model is built from the pinned contracts and
# awards release. Restore that pin before the builder reads it. Contracts
# then reads the generated procurement query artifacts in the browser.
node tools/hydrate_contracts_awards_release.mjs --disposable-tree
# District activity, the certified-business directory, and the ZAP lookup are
# pinned releases. Restore them before later builders and the site overlay.
node tools/hydrate_org_entity_geo_release.mjs --disposable-tree
# Land, people, exam, and notice lookups are pinned releases. Restore them
# before later builders and the site overlay.
node tools/hydrate_lookup_tail_release.mjs --disposable-tree
node tools/build_shared_procurement_read_model.mjs

# Capture tracked-path porcelain before materializing generated documents so a
# rewrite of committed read models fails closed instead of leaving residue.
TRACKED_BASELINE="$(mktemp "${TMPDIR:-/tmp}/cityscroll-tracked-baseline.XXXXXX")"
cleanup_tracked_baseline() {
  rm -f "${TRACKED_BASELINE}"
}
trap cleanup_tracked_baseline EXIT
node tools/assert_tracked_working_tree_unchanged.mjs --write-baseline "${TRACKED_BASELINE}"

# Functional tests exercise the static-first document routes. Materialize the
# gitignored browse/now shells here, but leave tracked read models and the
# pinned meetings release (especially site/data/shared_meeting_read_model.json)
# and the pinned contracts and awards release untouched — those change only
# through their real generators or the release pin. The contracts pin was
# restored above, before the procurement read model.
node tools/hydrate_meetings_release.mjs --disposable-tree
node tools/build_primary_documents.mjs --preserve-tracked
# Serve the public artifact shape used by Pages so client-imported capability modules
# are present during local browser checks.
node tools/build_public_site.mjs --source-dir . --site-dir _site
# Supply the same pinned data paths that the production Worker serves from R2.
node tools/hydrate_contracts_awards_release.mjs --disposable-tree --overlay-site-dir _site
node tools/hydrate_org_entity_geo_release.mjs --disposable-tree --overlay-site-dir _site
node tools/hydrate_lookup_tail_release.mjs --disposable-tree --overlay-site-dir _site
node tools/hydrate_application_runtime_release.mjs --disposable-tree --overlay-site-dir _site

node tools/assert_tracked_working_tree_unchanged.mjs --baseline "${TRACKED_BASELINE}"
