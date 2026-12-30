// The Leads front page against the lead file it is made from.
//
// One side is the published file, read as plain JSON. The other is the page
// the edge serves for each address a filter can make. Every figure the page
// prints and every row a view shows is compared with the file.
//
//   node --require ./tools/test_network.cjs test/helpers/leads_front_page_replay.mjs [--write]

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import edge from "../../site/pages_edge.mjs";
import { LEADS_FEED_SHOWN, leadShare } from "../../site/leads_page.mjs";

const root = new URL("../../", import.meta.url);
export const RECEIPT_PATH = "test/fixtures/leads/front-page-replay-receipt.json";
export const LEADS_PATH = "site/data/leads.json";
const COMMAND = "node --require ./tools/test_network.cjs test/helpers/leads_front_page_replay.mjs";
const LIMITS = "The replay establishes that the page prints the figures of the lead file frozen here, for every address a filter can make. It does not establish that the lead file is right, that a later lead file renders the same, that the script on the page filters in a browser, how the page looks, or that the live address answers.";

export const sha256 = (input) => createHash("sha256").update(input).digest("hex");
export const slugOf = (kind) => kind.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
export const decode = (html) => html.replace(/<[^>]+>/g, "").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&").replace(/\s+/g, " ").trim();
const number = (value) => new Intl.NumberFormat("en-US", { maximumSignificantDigits: 21 }).format(value);
const title = (lead) => lead.title_template.replace(/\{([a-z][a-z0-9_]*)\}/gi, (_, name) => number(lead.figures[name].value));

/** The lead file frozen by a receipt: the checkout's copy when it still matches, else the pinned revision. */
export function readPinned({ path, bytes, sha256: digest, revision }) {
  const matches = (input) => input?.length === bytes && sha256(input) === digest;
  const file = new URL(path, root);
  const checkout = existsSync(file) ? readFileSync(file) : null;
  if (matches(checkout)) return checkout.toString("utf8");
  try {
    const blob = execFileSync("git", ["cat-file", "blob", `${revision}:${path}`], {
      cwd: fileURLToPath(root), stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
    });
    return matches(blob) ? blob.toString("utf8") : null;
  } catch {
    return null;
  }
}

export async function page(text, search) {
  const env = { ASSETS: { fetch: async () => new Response(text, { headers: { "content-type": "application/json" } }) } };
  const response = await edge.fetch(new Request(`https://cityscroll.org/leads/${search}`), env, {});
  return { status: response.status, html: await response.text() };
}

/** What one served page prints, read back out of its markup. */
export function readPage(html) {
  const rows = [...html.matchAll(/<li class="leads-card leads-row" data-lead="([^"]+)" data-mismatch="([^"]+)" data-cross="([^"]+)"( hidden)?>([\s\S]*?)<\/li>/g)].map(([, slug, mismatch, cross, hidden, body]) => ({
    slug, mismatch, cross, visible: !hidden,
    title: decode(/<h3>([\s\S]*?)<\/h3>/.exec(body)[1]),
    count: Number(/data-lead-count="([^"]+)">([^<]*)</.exec(body)[1]),
    count_printed: /data-lead-count="([^"]+)">([^<]*)</.exec(body)[2],
    out_of: Number(/data-lead-out-of="([^"]+)">([^<]*)</.exec(body)[1]),
    out_of_printed: /data-lead-out-of="([^"]+)">([^<]*)</.exec(body)[2],
    whole: decode(/<div class="leads-whole">[\s\S]*?<p>([\s\S]*?)<\/p>/.exec(body)[1]),
    labels: Object.fromEntries([...body.matchAll(/data-lead-label="([a-z_]+)" data-lead-label-count="(\d+)"><b>([^<]*)<\/b>/g)].map(([, status, value, printed]) => [status, [Number(value), printed]])),
    usual: decode(/<p class="leads-usual"><b>Usually:<\/b> ([\s\S]*?)<\/p>/.exec(body)[1]),
    read: /data-lead-read="([^"]*)"/.exec(body)[1].split(" "),
    kinds: [.../<p class="leads-meta">([\s\S]*?)<\/p>/.exec(body)[1].matchAll(/<span class="leads-kind">([^<]*)<\/span>/g)].map((match) => decode(match[1])),
  }));
  const featured = /<article[^>]*data-lead-featured="([^"]+)">([\s\S]*?)<\/article>/.exec(html);
  return {
    rows,
    chips: [...html.matchAll(/data-leads-chip="([^"]+)" data-leads-label="([^"]+)">[^<]*<span data-leads-chip-count="(\d+)">([^<]*)<\/span>/g)].map(([, slug, label, count, printed]) => ({ slug, label: decode(label), count: Number(count), printed })),
    total: Number(/data-leads-total="(\d+)"/.exec(html)?.[1]),
    status: decode(/data-leads-status[^>]*>([^<]*)</.exec(html)?.[1] ?? ""),
    more: /data-leads-more( hidden)?>Show all (\d+) leads</.exec(html),
    featured: featured && {
      slug: featured[1],
      title: decode(/<h2[^>]*>([\s\S]*?)<\/h2>/.exec(featured[2])[1]),
      count: Number(/data-lead-count="([^"]+)"/.exec(featured[2])[1]),
      out_of: Number(/data-lead-out-of="([^"]+)"/.exec(featured[2])[1]),
    },
    input_sha256: /<meta name="input-sha256" content="([a-f0-9]{64})">/.exec(html)?.[1] ?? null,
  };
}

/**
 * Compares every address a filter can make with the file. Returns what was compared and what differed.
 * `served` is the file the page is made from; it differs from `text` only in a control that must fail.
 */
export async function compareLeadsFrontPage(text, { served = text } = {}) {
  const document = JSON.parse(text);
  const leads = Object.values(document.leads);
  const differences = [];
  const examples = [];
  let compared = 0;
  const check = (view, what, page, file) => {
    compared += 1;
    if (JSON.stringify(page) !== JSON.stringify(file)) differences.push({ view, what, page, file });
    else if (examples.length < 3 && /count of|labels of/.test(what)) examples.push({ view, what, page, file });
  };

  const whole = readPage((await page(served, "")).html);
  check("/leads/", "input digest printed on the page", whole.input_sha256, sha256(text));
  check("/leads/", "number of leads", [whole.total, whole.rows.length], [leads.length, leads.length]);
  check("/leads/", "order of leads", whole.rows.map((row) => row.slug), leads.map((lead) => lead.slug));
  for (const [index, kind] of document.mismatch_kinds.entries()) {
    const chip = whole.chips[index] ?? {};
    const count = leads.filter((lead) => lead.mismatch_kind === kind).length;
    check("/leads/", `chip ${kind}`, [chip.label, chip.count, chip.printed], [kind, count, number(count)]);
  }
  check("/leads/", "number of chips", whole.chips.length, document.mismatch_kinds.length);
  const newest = (lead) => lead.what_was_read.map((reading) => reading.read_on).sort().at(-1);
  const featured = leads.reduce((best, lead) => (newest(lead) > newest(best) ? lead : best));
  check("/leads/", "featured lead", whole.featured, { slug: featured.slug, title: title(featured), count: featured.count, out_of: featured.out_of });
  for (const lead of leads) {
    const row = whole.rows.find((candidate) => candidate.slug === lead.slug) ?? {};
    const share = leadShare(lead.count, lead.out_of);
    check("/leads/", `title of ${lead.slug}`, row.title, title(lead));
    check("/leads/", `count of ${lead.slug}`, [row.count, row.count_printed], [lead.count, number(lead.count)]);
    check("/leads/", `whole of ${lead.slug}`, [row.out_of, row.out_of_printed], [lead.out_of, number(lead.out_of)]);
    check("/leads/", `out-of line of ${lead.slug}`, row.whole, `${number(lead.count)} of ${number(lead.out_of)} ${title({ ...lead, title_template: lead.out_of_label })}${share}`);
    check("/leads/", `labels of ${lead.slug}`, row.labels, Object.fromEntries(Object.entries(lead.status_counts ?? {}).filter(([, value]) => value > 0).map(([status, value]) => [status, [value, number(value)]])));
    check("/leads/", `record kinds of ${lead.slug}`, [row.kinds, row.cross, row.mismatch], [lead.record_kinds, lead.record_kinds.map(slugOf).join(","), slugOf(lead.mismatch_kind)]);
    check("/leads/", `ordinary explanation of ${lead.slug}`, row.usual, title({ ...lead, title_template: lead.ordinary_explanations[0] }));
    check("/leads/", `days read of ${lead.slug}`, row.read, [...new Set(lead.what_was_read.map((reading) => reading.read_on))].sort());
  }

  const crossings = [...new Map(leads.map((lead) => [[...lead.record_kinds].sort().join("|"), lead.record_kinds])).values()];
  const views = [
    { search: "", matching: leads, words: "" },
    { search: "?show=all", matching: leads, all: true, words: "" },
    ...document.mismatch_kinds.map((kind) => ({ search: `?mismatch=${slugOf(kind)}`, matching: leads.filter((lead) => lead.mismatch_kind === kind), words: ` · ${kind}` })),
    ...crossings.flatMap(([a, b]) => [[a, b], [b, a]].slice(0, a === b ? 1 : 2).map(([first, second]) => ({
      search: `?cross=${slugOf(first)}%2C${slugOf(second)}`,
      matching: leads.filter(({ record_kinds: [c, d] }) => (a === c && b === d) || (a === d && b === c)),
      words: ` · ${first} × ${second}`,
    }))),
  ];
  for (const view of views) {
    const address = `/leads/${view.search}`;
    const answer = await page(served, view.search);
    const shown = view.all ? view.matching.length : Math.min(LEADS_FEED_SHOWN, view.matching.length);
    const got = readPage(answer.html);
    check(address, "status", answer.status, 200);
    check(address, "leads shown", got.rows.filter((row) => row.visible).map((row) => row.slug), view.matching.slice(0, shown).map((lead) => lead.slug));
    check(address, "line under the filters", got.status, `Showing ${shown} of ${leads.length} leads${view.words}`);
    check(address, "show-all control", [Boolean(got.more?.[1]), Number(got.more?.[2])], [shown >= view.matching.length, view.matching.length]);
  }
  return { views: views.length, leads: leads.length, items_compared: compared, differences, examples };
}

/** Runs the comparison on the input a receipt froze. Null when that input cannot be read here. */
export async function replay(receipt) {
  const text = readPinned(receipt.inputs.leads);
  if (text === null) return null;
  const start = performance.now();
  const result = await compareLeadsFrontPage(text);
  return { ...result, elapsed_ms: Number((performance.now() - start).toFixed(1)), verdict: result.differences.length ? "fail" : "pass" };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const bytes = readFileSync(new URL(LEADS_PATH, root));
  const write = process.argv.includes("--write");
  const receiptFile = new URL(RECEIPT_PATH, root);
  const inputs = write
    ? { leads: { path: LEADS_PATH, revision: execFileSync("git", ["log", "-1", "--format=%H", "--", LEADS_PATH], { cwd: fileURLToPath(root), encoding: "utf8" }).trim(), bytes: bytes.length, sha256: sha256(bytes) } }
    : JSON.parse(readFileSync(receiptFile, "utf8")).inputs;
  const result = await replay({ inputs });
  if (result === null) throw new Error(`The pinned input cannot be read: ${inputs.leads.path} at ${inputs.leads.revision}`);
  const receipt = {
    command: COMMAND,
    inputs,
    comparison: "Read the lead file as plain JSON. Serve the Leads front page from the same bytes for the unfiltered address, the show-all address, each kind of mismatch and each pair of record kinds in both orders. Compare every figure, label count, title, record kind, day read and ordinary explanation the page prints, the count on each filter, the featured lead, and the leads each address shows.",
    views: result.views,
    leads: result.leads,
    items_compared: result.items_compared,
    item_unit: "printed figure, printed text or list of leads shown, each checked against the lead file",
    differences: result.differences,
    examples: result.examples,
    elapsed_ms: result.elapsed_ms,
    verdict: result.verdict,
    limits: LIMITS,
  };
  if (write) writeFileSync(receiptFile, `${JSON.stringify(receipt, null, 2)}\n`);
  console.log(JSON.stringify(receipt, null, 2));
  if (result.differences.length) process.exitCode = 1;
}
