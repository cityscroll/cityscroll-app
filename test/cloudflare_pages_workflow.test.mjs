import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { parseWorkflowText } from "../tools/check_github_workflows_yaml.mjs";
import { PAGES_SMOKE_CHECKS } from "../tools/release_surface_reconciliation.mjs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("Cloudflare Pages is the sole public static deployment path", () => {
  const cf = read(".github/workflows/deploy-cloudflare-pages.yml");

  assert.equal(existsSync(new URL("../.github/workflows/deploy-pages.yml", import.meta.url)), false);
  assert.match(cf, /pages deploy _site/);
  assert.match(cf, /--project-name=cityscroll/);
  // Production branch is main; pull requests use a numbered preview branch.
  assert.match(cf, /branch=main|branch=\$\{\{\s*steps\.branch\.outputs\.branch\s*\}\}/);
  assert.doesNotMatch(cf, /deploy-pages@v4|GitHub Pages remains|GitHub Pages.*fallback/i);
  assert.match(cf, /Cloudflare Pages is the production static origin/);
});

test("Cloudflare Pages workflow provisions the project before first deploy", () => {
  const workflow = read(".github/workflows/deploy-cloudflare-pages.yml");
  const ensure = workflow.indexOf("tools/ensure_stable_pages.mjs project");
  const deploy = workflow.indexOf("pages deploy _site");
  assert.ok(ensure >= 0 && ensure < deploy, "Pages project must exist before deploy");
});

test("Cloudflare Pages workflow preserves custom-domain configuration", () => {
  const workflow = read(".github/workflows/deploy-cloudflare-pages.yml");
  assert.doesNotMatch(workflow, /ensure_stable_pages\.mjs domain/);
  assert.doesNotMatch(workflow, /--domain=/);
  assert.doesNotMatch(workflow, /pages domain add/i);
  // Production path may reference cityscroll.org for parity; custom-domain
  // attachment remains an explicit hosting configuration action.
  assert.doesNotMatch(workflow, /pages domains? (add|create)/i);
  assert.doesNotMatch(workflow, /Custom domains/i);
});

test("Pages hostname smoke and public route parity run after deploy", () => {
  const workflow = read(".github/workflows/deploy-cloudflare-pages.yml");
  assert.match(workflow, /live_url_smoke\.mjs/);
  assert.match(workflow, /pages_route_parity\.mjs/);
  assert.match(workflow, /--timeout-ms 720000/);
  assert.match(workflow, /needs:\s*deploy/);
  // Production alias smoke is via resolved origin; base-url is not a fixed host string.
  assert.match(workflow, /--base-url \$\{\{\s*steps\.origin\.outputs\.base_host\s*\}\}/);
  const smokeBlock = workflow.slice(workflow.indexOf("live_url_smoke"));
  assert.doesNotMatch(
    smokeBlock.slice(0, 500),
    /continue-on-error:\s*true/,
    "smoke must not soft-pass failures",
  );
  // Route parity against live production is production-only (not PR previews).
  assert.match(
    workflow,
    /Route inventory parity[\s\S]*?if:\s*needs\.deploy\.outputs\.is_preview\s*!=\s*'true'/,
  );
});

test("post-deploy smoke renders real civil-service exam rows on the deploy target", () => {
  const workflow = read(".github/workflows/deploy-cloudflare-pages.yml");
  const smoke = workflow.slice(workflow.indexOf("smoke:"));
  assert.match(smoke, /uses: \.\/\.github\/actions\/setup-playwright/);
  assert.match(smoke, /CROL_BASE:\s*\$\{\{\s*steps\.origin\.outputs\.base_url\s*\}\}/);
  assert.match(smoke, /CROL_DEMO_LINK_IDS: exam-guide/);
  assert.match(smoke, /python3 test\/functional\/20_demo_links\.py/);
  assert.doesNotMatch(smoke, /continue-on-error:\s*true/);
  // Must not hardcode production or the stable pages.dev alias as CROL_BASE.
  assert.doesNotMatch(smoke, /CROL_BASE:\s*https:\/\/cityscroll\.org\//);
  assert.doesNotMatch(smoke, /CROL_BASE:\s*https:\/\/cityscroll\.pages\.dev\//);
});

test("visible-map production smoke opens /near-you/ rather than the promoted homepage", () => {
  const source = read("test/functional/60_near_you_visible_map.py");
  assert.match(source, /NEAR_YOU_MAP_PATH = "\/near-you\/"/);
  assert.equal(source.match(/page\.goto\(near_you_map_url\(base\)\)/g)?.length, 2);
  assert.doesNotMatch(source, /page\.goto\(base\.rstrip\('\/'\) \+ '\/'\)/);
  assert.match(source, /history\.replaceState\(\{\}, '', '\/near-you\/\?surface=records/);
});

test("deploy uses the shared verified build action", () => {
  const workflow = read(".github/workflows/deploy-cloudflare-pages.yml");
  const action = read(".github/actions/build-site/action.yml");
  assert.match(workflow, /uses: \.\/\.github\/actions\/build-site/);
  assert.match(workflow, /secrets\.CLOUDFLARE_API_TOKEN/);
  assert.match(action, /tools\/build_cloudflare_pages\.mjs/);
  assert.doesNotMatch(action, /review-channel/);
  const stamp = read("tools/build_cloudflare_pages.mjs").indexOf("stamp_i18n_assets.py");
  const verify = read("tools/build_cloudflare_pages.mjs").indexOf("i18n_refs.py");
  const boundary = read("tools/build_cloudflare_pages.mjs").indexOf("verify_public_artifact.py");
  assert.ok(stamp >= 0 && verify >= 0 && boundary >= 0);
});

test("public artifact gate rejects repository-only paths", () => {
  const root = mkdtempSync(join(tmpdir(), "crol-public-artifact-"));
  try {
    writeFileSync(join(root, "index.html"), "<!doctype html><title>Public</title><body>Public</body>");
    let result = spawnSync(
      "python3",
      ["tools/verify_public_artifact.py", "--site-root", root],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);

    mkdirSync(join(root, "internal"));
    writeFileSync(join(root, "internal", "notes.txt"), "not public");
    result = spawnSync(
      "python3",
      ["tools/verify_public_artifact.py", "--site-root", root],
      { encoding: "utf8" },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /repository-only path/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("scheduled Pages deploys stage the authenticated graph and record a Desk publication heartbeat", () => {
  const workflow = read(".github/workflows/deploy-cloudflare-pages.yml");
  const action = read(".github/actions/build-site/action.yml");
  const build = read("tools/build_cloudflare_pages.mjs");
  const graphArtifactNames = workflow.match(/name: data-source-graph-\$\{\{ github\.run_id \}\}/g) || [];
  assert.equal(
    graphArtifactNames.length,
    1,
    "the desk graph artifact name is uploaded once; a second upload of the same name conflicts",
  );
  assert.match(workflow, /name: data-source-graph-\$\{\{ github\.run_id \}\}/);
  assert.match(workflow, /desk-health-publication-cycle\.json/);
  assert.match(workflow, /cycle: "desk-publication"/);
  assert.match(workflow, /github\.event_name == 'schedule'/);
  assert.match(workflow, /secrets\.ADMIN_KEY/);
  assert.match(workflow, /Stamp Desk publication clock after accepted heartbeat/);
  assert.match(workflow, /--stamp-publication/);
  assert.match(workflow, /--heartbeat-accepted/);
  assert.match(workflow, /--publication-at/);
  assert.match(workflow, /overwrite: true/);
  assert.match(workflow, /retention-days: 90/);
  assert.match(action, /DESK_PUBLICATION_OBSERVATION_AT/);
  assert.match(action, /DESK_PUBLICATION_STARTED_AT/);
  assert.match(build, /GITHUB_EVENT_NAME/);
  const heartbeat = workflow.indexOf("Record Desk publication heartbeat");
  const stamp = workflow.indexOf("Stamp Desk publication clock after accepted heartbeat");
  const retain = workflow.indexOf("Retain publication receipt after heartbeat");
  const budgets = workflow.indexOf("Verify hosting budgets");
  assert.ok(heartbeat >= 0 && stamp > heartbeat && retain > stamp && budgets > retain);
  assert.equal(
    workflow.slice(0, heartbeat).includes("name: data-source-graph-${{ github.run_id }}"),
    false,
    "nothing uploads the desk graph before the publication heartbeat",
  );
  const retainBlock = workflow.slice(retain, budgets);
  assert.match(retainBlock, /name: data-source-graph-\$\{\{ github\.run_id \}\}/);
  assert.match(
    retainBlock,
    /github\.event_name == 'schedule' \|\| github\.event_name == 'workflow_dispatch'/,
  );
  assert.doesNotMatch(retainBlock, /github\.event_name == 'push'/);
});

test("Pages deploy retains and binds release-surface evidence", () => {
  const workflow = read(".github/workflows/deploy-cloudflare-pages.yml");
  const action = read(".github/actions/build-site/action.yml");
  assert.match(action, /check_release_surface_reconciliation\.mjs/);
  assert.match(action, /source_health_observations\.json/);
  assert.match(workflow, /update_release_surface_receipt\.mjs/);
  assert.match(workflow, /check_deployment_health\.mjs --write/);
  assert.match(workflow, /--boundary cloudflare-pages/);
  assert.match(workflow, /actions\/upload-artifact@v4/);
  assert.match(workflow, /cloudflare-pages-release-evidence-\$\{\{ github\.run_id \}\}/);
  assert.match(workflow, /if-no-files-found: warn/);
});

test("Pages finalizes smoke after every release check, even on failure", () => {
  const [{ jobs }] = parseWorkflowText(read(".github/workflows/deploy-cloudflare-pages.yml"));
  const steps = jobs.smoke.steps;
  const checks = steps.filter(step => step.env?.CITYSCROLL_LIVE_CHECK);
  const finalize = steps.find(step => step.run?.includes("--stage live_smoke"));
  const upload = steps.find(step => step.with?.name === "cloudflare-pages-release-evidence-final");
  assert.equal(checks.length, 12);
  assert.equal(checks.filter(step => step.env.CITYSCROLL_LIVE_CHECK === "project-connections").length, 2);
  assert.ok(checks.every(step => steps.indexOf(step) < steps.indexOf(finalize)),
    "both project-connections checks must precede the final receipt");
  assert.ok(steps.indexOf(finalize) < steps.indexOf(upload));
  assert.equal(finalize.if, "always()");
  assert.equal(upload.if, "always()");
  assert.match(upload.with.path, /release-surface-receipt\.json/);
  assert.match(upload.with.path, /live-probe\.json/);
  assert.equal(finalize.env.SMOKE_JOB_STATUS, "${{ job.status }}");
  assert.equal(finalize.env.IS_PREVIEW, "${{ needs.deploy.outputs.is_preview }}");
  const outcomes = JSON.parse(finalize.env.SMOKE_OUTCOMES);
  assert.deepEqual(outcomes, Object.fromEntries(checks.map(({ id }) => [id, "${{ steps." + id + ".outcome }}"])));
  assert.deepEqual(Object.keys(outcomes).sort(), Object.keys(PAGES_SMOKE_CHECKS).sort());
  for (const check of checks) {
    const condition = PAGES_SMOKE_CHECKS[check.id] === "production" ? "needs.deploy.outputs.is_preview != 'true'" : undefined;
    assert.equal(check.if, condition, check.name);
    assert.ok(!check["continue-on-error"]);
  }
  assert.match(finalize.run, /evidence\.workflow_sha = process\.env\.GITHUB_SHA/);
  assert.match(finalize.run, /--evidence-file \.artifacts\/live-probe\.json/);
  assert.doesNotMatch(finalize.run, /--status/);
});

test("production Pages deploys automatically for every main push without blocking on unrelated live refreshes", () => {
  const workflow = read(".github/workflows/deploy-cloudflare-pages.yml");
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /^\s+push:\n\s+branches:\s*\[main\]/m);
  assert.doesNotMatch(workflow, /^\s+pull_request:/m);
  assert.match(workflow, /branch="main"/);
  assert.match(workflow, /GitHub Actions is the canonical production path/);
  assert.match(
    workflow,
    /refresh-decision-outcomes:\s*\$\{\{\s*github\.event_name\s*==\s*'schedule'\s*\|\|\s*inputs\.refresh_decision_outcomes\s*\}\}/,
  );
});

test("production Pages deploys on a daily schedule that refreshes Contracts before the NYC workday", () => {
  const workflow = read(".github/workflows/deploy-cloudflare-pages.yml");
  assert.match(workflow, /^\s+schedule:/m);
  assert.match(workflow, /- cron:\s*"15 10 \* \* \*"/);
  assert.match(
    workflow,
    /refresh-resident-snapshots:\s*\$\{\{\s*github\.event_name\s*==\s*'schedule'\s*\|\|\s*inputs\.refresh_resident_snapshots\s*\}\}/,
  );
  const action = read(".github/actions/build-site/action.yml");
  assert.match(action, /refresh-resident-snapshots:/);
  assert.match(action, /REFRESH_RESIDENT_SNAPSHOTS/);
});

test("Contracts resident-snapshot refresh is a separate control from the existing decision-outcomes refresh", () => {
  const workflow = read(".github/workflows/deploy-cloudflare-pages.yml");
  assert.match(workflow, /refresh_decision_outcomes:/);
  assert.match(workflow, /refresh_resident_snapshots:/);
  // Scheduled runs and manual dispatches own live upstream refreshes; main pushes stay decoupled.
  assert.match(
    workflow,
    /refresh-decision-outcomes:\s*\$\{\{\s*github\.event_name\s*==\s*'schedule'\s*\|\|\s*inputs\.refresh_decision_outcomes\s*\}\}/,
  );
});

test("post-deploy smoke checks the deployed Contracts snapshot freshness", () => {
  const workflow = read(".github/workflows/deploy-cloudflare-pages.yml");
  const smoke = workflow.slice(workflow.indexOf("smoke:"));
  assert.match(smoke, /CROL_CONTRACTS_FRESHNESS_STRICT: "1"/);
  assert.match(smoke, /python3 test\/functional\/48_contracts_freshness_live\.py/);
});
