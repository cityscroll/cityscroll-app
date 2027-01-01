#!/usr/bin/env node
/**
 * Route inventory parity sweep between two static-site origins.
 *
 * Compares HTTP status and a content marker for every path in the site's
 * public route inventory (sitemap pages plus robots/sitemap). Used to prove
 * the direct Cloudflare Pages hostname matches the public custom domain.
 * Never prints credentials.
 */

import { pathToFileURL } from "node:url";
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  CONTENT_MARKER,
  cacheBustUrl,
  classifyProbe,
  formatStatusChain,
  probeUrl,
} from "./live_url_smoke.mjs";

/** Public static routes that must match between hosts after a parallel deploy. */
export const ROUTE_INVENTORY = Object.freeze([
  { path: "/", id: "home", kind: "html", marker: CONTENT_MARKER },
  { path: "/now/", id: "now", kind: "html", marker: CONTENT_MARKER },
  { path: "/near-you/", id: "near-you", kind: "html", marker: CONTENT_MARKER },
  { path: "/following/", id: "following", kind: "html", marker: CONTENT_MARKER },
  { path: "/browse/", id: "browse", kind: "html", marker: CONTENT_MARKER },
  { path: "/browse/contracts/", id: "browse-contracts", kind: "html", marker: CONTENT_MARKER },
  { path: "/browse/people/", id: "browse-people", kind: "html", marker: CONTENT_MARKER },
  { path: "/browse/staffing/", id: "browse-staffing", kind: "html", marker: CONTENT_MARKER },
  { path: "/browse/exams/", id: "browse-exams", kind: "html", marker: CONTENT_MARKER },
  { path: "/browse/zoning/", id: "browse-zoning", kind: "html", marker: CONTENT_MARKER },
  { path: "/browse/property/", id: "browse-property", kind: "html", marker: CONTENT_MARKER },
  { path: "/browse/rules/", id: "browse-rules", kind: "html", marker: CONTENT_MARKER },
  { path: "/browse/meetings/", id: "browse-meetings", kind: "html", marker: CONTENT_MARKER },
  { path: "/guide/", id: "guide", kind: "html", marker: CONTENT_MARKER },
  { path: "/guide/start/explore-housing-across-city-records/", id: "guide-tutorial-housing", kind: "html", marker: CONTENT_MARKER },
  { path: "/guide/start/trace-a-notice-to-the-duty-behind-it/", id: "guide-tutorial-notice-mandate", kind: "html", marker: CONTENT_MARKER },
  { path: "/guide/start/trace-an-award-and-keep-the-trail/", id: "guide-tutorial-award-trail", kind: "html", marker: CONTENT_MARKER },
  { path: "/guide/how-to/find-and-narrow-records/", id: "guide-how-to-find-and-narrow-records", kind: "html", marker: CONTENT_MARKER },
  { path: "/guide/how-to/follow-a-search/", id: "guide-how-to-follow-a-search", kind: "html", marker: CONTENT_MARKER },
  { path: "/guide/how-to/follow-a-community-board/", id: "guide-how-to-follow-a-community-board", kind: "html", marker: CONTENT_MARKER },
  { path: "/guide/how-to/put-dates-in-your-calendar/", id: "guide-how-to-put-dates-in-your-calendar", kind: "html", marker: CONTENT_MARKER },
  { path: "/guide/how-to/read-a-land-use-projects-next-step/", id: "guide-how-to-read-a-land-use-project", kind: "html", marker: CONTENT_MARKER },
  { path: "/guide/how-to/check-the-evidence-behind-a-connection/", id: "guide-how-to-connection-evidence", kind: "html", marker: CONTENT_MARKER },
  { path: "/guide/how-to/look-at-records-as-of-a-day/", id: "guide-how-to-as-of-day", kind: "html", marker: CONTENT_MARKER },
  { path: "/guide/how-to/collect-records-and-export-them/", id: "guide-how-to-collect-records", kind: "html", marker: CONTENT_MARKER },
  { path: "/guide/understand/what-a-public-record-tells-you/", id: "guide-understand-public-record", kind: "html", marker: CONTENT_MARKER },
  { path: "/guide/understand/how-records-are-connected/", id: "guide-understand-connections", kind: "html", marker: CONTENT_MARKER },
  { path: "/guide/understand/dates-and-missing-information/", id: "guide-understand-dates", kind: "html", marker: CONTENT_MARKER },
  { path: "/guide/understand/flags-and-historical-patterns/", id: "guide-understand-flags", kind: "html", marker: CONTENT_MARKER },
  { path: "/guide/reference/glossary/", id: "guide-reference-glossary", kind: "html", marker: CONTENT_MARKER },
  { path: "/guide/reference/controls-and-outputs/", id: "guide-reference-controls", kind: "html", marker: CONTENT_MARKER },
  { path: "/guide/reference/sources-and-coverage/", id: "guide-reference-sources", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/comment-under-7-days", id: "lead-comment-under-7-days", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/notice-and-checkbook-amounts", id: "lead-notice-and-checkbook-amounts", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/two-award-methods", id: "lead-two-award-methods", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/registered-before-solicitation", id: "lead-registered-before-solicitation", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/paid-over-the-limit", id: "lead-paid-over-the-limit", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/paid-long-after-end", id: "lead-paid-long-after-end", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/reversed-and-repaid", id: "lead-reversed-and-repaid", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/vendor-connections", id: "lead-vendor-connections", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/one-bidder", id: "lead-one-bidder", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/loser-then-subcontractor", id: "lead-loser-then-subcontractor", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/20000-dollar-orders", id: "lead-20000-dollar-orders", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/leased-lots-no-owner", id: "lead-leased-lots-no-owner", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/sold-before-the-lease", id: "lead-sold-before-the-lease", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/landlord-also-owner", id: "lead-landlord-also-owner", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/leased-and-vacant", id: "lead-leased-and-vacant", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/leased-with-hazard-violations", id: "lead-leased-with-hazard-violations", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/child-care-unsafe-building", id: "lead-child-care-unsafe-building", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/child-care-expired-permit", id: "lead-child-care-expired-permit", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/nonprofit-owns-leased-lot", id: "lead-nonprofit-owns-leased-lot", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/nonprofit-government-grants", id: "lead-nonprofit-government-grants", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/lobbying-and-awards", id: "lead-lobbying-and-awards", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/former-managers-as-principals", id: "lead-former-managers-as-principals", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/landlords-who-lobby", id: "lead-landlords-who-lobby", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/lobbied-before-the-lease", id: "lead-lobbied-before-the-lease", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/paid-while-ordered-vacated", id: "lead-paid-while-ordered-vacated", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/donors-with-agency-contracts", id: "lead-donors-with-agency-contracts", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/missing-subcontractors", id: "lead-missing-subcontractors", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/repeat-renewals", id: "lead-repeat-renewals", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/capital-project-delays", id: "lead-capital-project-delays", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/exclusion-lists", id: "lead-exclusion-lists", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/audit-follow-up", id: "lead-audit-follow-up", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/short-deadlines", id: "lead-short-deadlines", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/bid-document-changes", id: "lead-bid-document-changes", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/retroactive-registration", id: "lead-retroactive-registration", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/awards-without-competition", id: "lead-awards-without-competition", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/concentrated-markets", id: "lead-concentrated-markets", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/contracted-housing-hazard-violations", id: "lead-contracted-housing-hazard-violations", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/contracted-site-in-aep", id: "lead-contracted-site-in-aep", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/holding-entity-violation-concentration", id: "lead-holding-entity-violation-concentration", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/pending-contract-value-jump", id: "lead-pending-contract-value-jump", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/land-use-applicants-with-city-business", id: "lead-land-use-applicants-with-city-business", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/campaign-donations-by-employer", id: "lead-campaign-donations-by-employer", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/former-managers-on-deeds", id: "lead-former-managers-on-deeds", kind: "html", marker: CONTENT_MARKER },
  { path: "/oversight/registered-value-growth/", id: "oversight-registered-value-growth", kind: "html", marker: CONTENT_MARKER },
  { path: "/oversight/days-to-first-payment/", id: "oversight-days-to-first-payment", kind: "html", marker: CONTENT_MARKER },
  { path: "/oversight/solicitations-without-a-resolution/", id: "oversight-solicitations-without-a-resolution", kind: "html", marker: CONTENT_MARKER },
  { path: "/oversight/planned-procurements/", id: "oversight-planned-procurements", kind: "html", marker: CONTENT_MARKER },
  { path: "/oversight/payments-after-the-end-date/", id: "oversight-payments-after-the-end-date", kind: "html", marker: CONTENT_MARKER },
  { path: "/oversight/large-registered-increases/", id: "oversight-large-registered-increases", kind: "html", marker: CONTENT_MARKER },
  { path: "/oversight/prequalified-list-awards/", id: "oversight-prequalified-list-awards", kind: "html", marker: CONTENT_MARKER },
  { path: "/oversight/technology-and-consulting/", id: "oversight-technology-and-consulting", kind: "html", marker: CONTENT_MARKER },
  { path: "/oversight/emergency-contract-length/", id: "oversight-emergency-contract-length", kind: "html", marker: CONTENT_MARKER },
  { path: "/oversight/mwbe-payment-share/", id: "oversight-mwbe-payment-share", kind: "html", marker: CONTENT_MARKER },
  { path: "/oversight/payments-by-month/", id: "oversight-payments-by-month", kind: "html", marker: CONTENT_MARKER },
  { path: "/oversight/spending-categories/", id: "oversight-spending-categories", kind: "html", marker: CONTENT_MARKER },
  { path: "/capital-projects/", id: "capital-projects", kind: "html", marker: CONTENT_MARKER },
  { path: "/mta-contracts/", id: "mta-contracts", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/", id: "leads", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/questions/", id: "lead-questions", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/questions/all/", id: "lead-questions", kind: "html", marker: CONTENT_MARKER },
  { path: "/leads/method/", id: "leads", kind: "html", marker: CONTENT_MARKER },
  { path: "/about.html", id: "about", kind: "html", marker: CONTENT_MARKER, externalSameOrigin: true },
  { path: "/data-health/", id: "data-health", kind: "html", marker: CONTENT_MARKER },
  { path: "/api.html", id: "api", kind: "html", marker: CONTENT_MARKER },
  { path: "/changelog.html", id: "changelog-redirect", kind: "html", marker: CONTENT_MARKER, retired: true, externalSameOrigin: true },
  { path: "/data.html", id: "data-redirect", kind: "html", marker: CONTENT_MARKER, retired: true },
  { path: "/standards.html", id: "standards-redirect", kind: "html", marker: CONTENT_MARKER, retired: true, externalSameOrigin: true },
  { path: "/stats.html", id: "stats", kind: "html", marker: CONTENT_MARKER },
  { path: "/robots.txt", id: "robots", kind: "text", marker: /Sitemap:\s*https:\/\/cityscroll\.org\/sitemap\.xml/i },
  { path: "/sitemap.xml", id: "sitemap", kind: "xml", marker: /<urlset\b/i },
  { path: "/llms.txt", id: "llms", kind: "text", marker: /^# CityScroll\n/ },
]);

export const DEFAULT_REFERENCE_ORIGIN = "https://cityscroll.org";
export const DEFAULT_CANDIDATE_ORIGIN = "https://cityscroll.pages.dev";

// One full attempt probes the inventory on both origins. Deploy pipelines run a
// 720s timeout with a 20s interval, so at most floor(720000 / 20000) + 1 = 37
// attempts can run (t = 0s through t = 720s). 37 * 206 = 7622 external requests;
// tools/test_network.json budgets 7622 for that retry window.
export const REQUESTS_PER_ATTEMPT = ROUTE_INVENTORY.length * 2;

export function joinOrigin(origin, path) {
  const base = String(origin || "").replace(/\/+$/, "");
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${base}${suffix}`;
}

export function targetsForOrigin(origin, inventory = ROUTE_INVENTORY) {
  return inventory.map((route) => ({
    id: route.id,
    path: route.path,
    kind: route.kind,
    url: joinOrigin(origin, route.path),
    marker: route.marker,
    externalSameOrigin: route.externalSameOrigin === true,
  }));
}

/**
 * Probe one origin for the full inventory.
 * @returns {Promise<object[]>}
 */
export async function probeInventory(origin, opts = {}) {
  const targets = targetsForOrigin(origin, opts.inventory ?? ROUTE_INVENTORY);
  const results = [];
  for (const target of targets) {
    const probe = await probeUrl(target.url, {
      fetchImpl: opts.fetchImpl,
      maxRedirects: opts.maxRedirects,
      requestTimeoutMs: opts.requestTimeoutMs,
      cacheBust: opts.cacheBust !== false,
      now: opts.now,
      marker: target.marker,
    });
    results.push({
      id: target.id,
      path: target.path,
      kind: target.kind,
      origin,
      url: target.url,
      finalStatus: probe.finalStatus,
      finalUrl: probe.finalUrl,
      statusChain: probe.statusChain,
      ok: probe.classification.ok,
      reason: probe.classification.ok ? null : probe.classification.reason,
      markerMatched: probe.classification.ok,
      externalSameOrigin: target.externalSameOrigin === true,
      bodyBytes: (probe.body || "").length,
    });
  }
  return results;
}

/**
 * Compare reference vs candidate inventories.
 * @returns {{ ok: boolean, rows: object[], failures: string[] }}
 */
export function compareInventories(referenceRows, candidateRows) {
  const byPath = new Map(candidateRows.map((row) => [row.path, row]));
  const rows = [];
  const failures = [];

  for (const ref of referenceRows) {
    const cand = byPath.get(ref.path);
    const externalSameOrigin = ref.externalSameOrigin === true;
    const statusMatch = externalSameOrigin || (Boolean(cand) && ref.finalStatus === cand.finalStatus);
    const bothOk = externalSameOrigin ? ref.ok : Boolean(cand) && ref.ok && cand.ok;
    const parityOk = statusMatch && bothOk;
    const row = {
      path: ref.path,
      id: ref.id,
      kind: ref.kind,
      reference: {
        status: ref.finalStatus,
        ok: ref.ok,
        reason: ref.reason,
        chain: formatStatusChain(ref.statusChain),
      },
      candidate: cand
        ? {
            status: cand.finalStatus,
            ok: cand.ok,
            reason: cand.reason,
            chain: formatStatusChain(cand.statusChain),
          }
        : null,
      statusMatch,
      parityOk,
    };
    rows.push(row);
    if (!parityOk) {
      const detail = externalSameOrigin
        ? `production origin failed (${ref.reason || `status ${ref.finalStatus}`})`
        : !cand
          ? "missing candidate probe"
          : !statusMatch
            ? `status ${ref.finalStatus} vs ${cand.finalStatus}`
            : `content failure ref=${ref.reason || "ok"} cand=${cand.reason || "ok"}`;
      failures.push(`${ref.path}: ${detail}`);
    }
  }

  return { ok: failures.length === 0, rows, failures };
}

export function formatParityReport({
  referenceOrigin,
  candidateOrigin,
  comparedAt,
  comparison,
  referenceRows,
  candidateRows,
}) {
  const lines = [
    "# Cloudflare Pages route parity report",
    "",
    "The direct Cloudflare Pages hostname is compared against the public site",
    "for every path in the public route inventory.",
    "",
    `- Compared at: ${comparedAt}`,
    `- Reference (live): ${referenceOrigin}`,
    `- Candidate (Pages): ${candidateOrigin}`,
    `- Inventory size: ${ROUTE_INVENTORY.length}`,
    `- Overall: ${comparison.ok ? "PASS" : "FAIL"}`,
    "",
    "## Routes",
    "",
    "| Path | Ref status | Cand status | Marker | Parity |",
    "| --- | ---: | ---: | --- | --- |",
  ];

  for (const row of comparison.rows) {
    const marker = row.parityOk
      ? "ok"
      : row.candidate?.ok === false
        ? "candidate marker miss"
        : row.reference?.ok === false
          ? "reference marker miss"
          : "mismatch";
    lines.push(
      `| \`${row.path}\` | ${row.reference.status} | ${row.candidate?.status ?? "—"} | ${marker} | ${row.parityOk ? "pass" : "FAIL"} |`,
    );
  }

  if (comparison.failures.length) {
    lines.push("", "## Failures", "");
    for (const failure of comparison.failures) {
      lines.push(`- ${failure}`);
    }
  } else {
    lines.push(
      "",
      "## Result",
      "",
      "Every inventory route returned HTTP 200 with the expected content marker",
      "on both hosts. Status codes matched path-for-path.",
    );
  }

  lines.push(
    "",
    "## Probe detail",
    "",
    "### Reference",
    "",
  );
  for (const row of referenceRows) {
    lines.push(
      `- \`${row.path}\` status=${row.finalStatus} ok=${row.ok} chain=${formatStatusChain(row.statusChain)}`,
    );
  }
  lines.push("", "### Candidate", "");
  for (const row of candidateRows) {
    lines.push(
      `- \`${row.path}\` status=${row.finalStatus} ok=${row.ok} chain=${formatStatusChain(row.statusChain)}`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

export const DEFAULT_TIMEOUT_MS = 180_000;
export const DEFAULT_INTERVAL_MS = 10_000;

// The live-check request budget (tools/test_network.cjs) refuses every request
// after the limit, so each later probe would only repeat this message.
const REQUEST_BUDGET_EXHAUSTED = /exceeded its budget of \d+ external requests/;

function parseArgs(argv) {
  const opts = {
    reference: DEFAULT_REFERENCE_ORIGIN,
    candidate: DEFAULT_CANDIDATE_ORIGIN,
    out: null,
    cacheBust: true,
    requestTimeoutMs: 20_000,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    intervalMs: DEFAULT_INTERVAL_MS,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--reference") opts.reference = argv[++i];
    else if (arg === "--candidate") opts.candidate = argv[++i];
    else if (arg === "--out") opts.out = argv[++i];
    else if (arg === "--no-cache-bust") opts.cacheBust = false;
    else if (arg === "--request-timeout-ms") opts.requestTimeoutMs = Number(argv[++i]);
    else if (arg === "--timeout-ms") opts.timeoutMs = Number(argv[++i]);
    else if (arg === "--interval-ms") opts.intervalMs = Number(argv[++i]);
    else if (arg === "--help" || arg === "-h") opts.help = true;
  }
  return opts;
}

/**
 * Probe both origins until parity passes or the retry window elapses.
 * Fresh deploys can return 522/5xx on pages.dev for a short window before the edge is ready.
 */
export async function runParity({
  reference,
  candidate,
  cacheBust = true,
  requestTimeoutMs = 20_000,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  intervalMs = DEFAULT_INTERVAL_MS,
  fetchImpl,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => Date.now(),
} = {}) {
  const deadline = now() + timeoutMs;
  let attempts = 0;
  let referenceRows = [];
  let candidateRows = [];
  let comparison = { ok: false, rows: [], failures: ["not started"] };
  let lastCompleteAttempt = null;

  while (true) {
    attempts += 1;
    referenceRows = await probeInventory(reference, {
      cacheBust,
      requestTimeoutMs,
      fetchImpl,
      now: now(),
    });
    candidateRows = await probeInventory(candidate, {
      cacheBust,
      requestTimeoutMs,
      fetchImpl,
      now: now(),
    });
    const budgetRow = [...referenceRows, ...candidateRows].find((row) =>
      REQUEST_BUDGET_EXHAUSTED.test(row.reason || ""),
    );
    if (budgetRow) {
      // A spent budget refuses every later request, so waiting out the window
      // cannot add information. Report the last attempt that actually ran in
      // full; it holds the real mismatching paths instead of budget errors.
      const preserved = lastCompleteAttempt ?? { referenceRows, candidateRows, comparison };
      console.error(
        `route parity stopped: live-check request budget spent on attempt ${attempts}`
          + (lastCompleteAttempt ? `; reporting attempt ${attempts - 1}` : "; no attempt completed before it ran out"),
      );
      return {
        ok: false,
        attempts,
        referenceRows: preserved.referenceRows,
        candidateRows: preserved.candidateRows,
        comparison: preserved.comparison,
        budgetExhausted: true,
      };
    }
    comparison = compareInventories(referenceRows, candidateRows);
    if (comparison.ok) {
      return { ok: true, attempts, referenceRows, candidateRows, comparison };
    }
    lastCompleteAttempt = { referenceRows, candidateRows, comparison };
    const remaining = deadline - now();
    if (remaining <= 0) break;
    console.error(
      `route parity attempt ${attempts} failed (${comparison.failures.length} path(s)); retrying…`,
    );
    await sleep(Math.min(intervalMs, Math.max(0, remaining)));
    if (now() > deadline) break;
  }

  return { ok: false, attempts, referenceRows, candidateRows, comparison };
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(`Usage: node tools/pages_route_parity.mjs \\
  [--reference ${DEFAULT_REFERENCE_ORIGIN}] \\
  [--candidate ${DEFAULT_CANDIDATE_ORIGIN}] \\
  [--out docs/evidence/cloudflare-pages-route-parity.md] \\
  [--timeout-ms ${DEFAULT_TIMEOUT_MS}] [--interval-ms ${DEFAULT_INTERVAL_MS}]

Probes the full route inventory on both origins and writes a parity report.
Retries inside the timeout window so a fresh pages.dev deploy can warm up.
`);
    return 0;
  }

  console.log(
    `route parity: reference=${opts.reference} candidate=${opts.candidate} `
    + `routes=${ROUTE_INVENTORY.length} (timeout ${opts.timeoutMs}ms)`,
  );

  const result = await runParity({
    reference: opts.reference,
    candidate: opts.candidate,
    cacheBust: opts.cacheBust,
    requestTimeoutMs: opts.requestTimeoutMs,
    timeoutMs: opts.timeoutMs,
    intervalMs: opts.intervalMs,
  });
  const comparedAt = new Date().toISOString();
  const report = formatParityReport({
    referenceOrigin: opts.reference,
    candidateOrigin: opts.candidate,
    comparedAt,
    comparison: result.comparison,
    referenceRows: result.referenceRows,
    candidateRows: result.candidateRows,
  });

  if (opts.out) {
    mkdirSync(dirname(opts.out), { recursive: true });
    writeFileSync(opts.out, report, "utf8");
    console.log(`wrote ${opts.out}`);
  } else {
    process.stdout.write(report);
  }

  if (!result.ok) {
    if (result.budgetExhausted) {
      console.error(
        `route parity stopped after ${result.attempts} attempt(s): live-check request budget spent`,
      );
    }
    console.error(
      `route parity FAILED after ${result.attempts} attempt(s) (${result.comparison.failures.length} path(s))`,
    );
    for (const failure of result.comparison.failures) console.error(`  ${failure}`);
    return 1;
  }

  console.log(`route parity PASS after ${result.attempts} attempt(s)`);
  return 0;
}

// re-export cacheBustUrl so tests can assert inventory URLs stay cache-busted via probe
export { cacheBustUrl };

const isDirect = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirect) await import("./test_network.cjs");
if (isDirect) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
