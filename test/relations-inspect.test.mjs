/**
 * A record in Browse shows the two cited sources behind each documented
 * relation, and shows nothing when the evidence did not arrive.
 *
 *   node --test test/relations-inspect.test.mjs test/research-connections.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildBrowseView, renderBrowseView } from "../site/browse_view.mjs";
import {
  MAX_LISTED_RELATIONS,
  RELATION_STRINGS,
  inspectRelations,
  installRelationInspection,
  openRecord,
  relationRecordRef,
  relationsIn,
  renderRelationInspection,
} from "../site/relations_inspection.mjs";
import { emptyRelationReadState, readRelationProjection, attachRelationProjection, refreshRelationReads } from "../site/relations_reads.mjs";
import { MAX_BROWSE_RECORDS, attachBrowseRelations } from "../tools/build_relations_reads.mjs";
import { discoverClientModuleGraph } from "../tools/client_module_graph.mjs";
import { publicSitePayloadFiles } from "../tools/lib/public_site_payload.mjs";

const ROOT = join(import.meta.dirname, "..");
const CASES = join(ROOT, "test/fixtures/relations_inspect/cases.json");
const cases = JSON.parse(readFileSync(CASES, "utf8"));
const LANGUAGES = ["en", "es", "zh-Hans", "ru", "bn", "ht", "ko", "fr", "pl", "ar", "ur"];
const RECORDS = cases.payload.notices.map((row) => row.request_id);
const { state } = refreshRelationReads(emptyRelationReadState(), cases);
const attached = attachBrowseRelations(cases.payload, state, { records: RECORDS });

const browse = (payload, query = "") => (
  renderBrowseView(buildBrowseView("contracts", payload, new URLSearchParams(query), { route: "/browse/contracts/" }))
);
const inspected = (from, extra = "") => browse(attached, `q=garden&cx_from=${encodeURIComponent(from)}${extra}`);
const articles = (html) => html.split("<article data-relation=").slice(1).map((part) => part.split("</article>")[0]);
const text = (html) => html.replace(/<style>[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

/** The English dictionary and each translation, read as the runtime reads them. */
function dictionary(language) {
  const file = language === "en" ? "site/i18n.js" : `site/i18n/lang/${language}.js`;
  const lines = readFileSync(join(ROOT, file), "utf8").split("\n").filter((line) => /^ {4}relation_\w+: "/.test(line));
  return Object.fromEntries(lines.map((line) => {
    const at = line.indexOf(":");
    return [line.slice(4, at), JSON.parse(line.slice(at + 1).trim().replace(/,$/, ""))];
  }));
}

/**
 * Compare a rendered inspection with the evidence it came from: every excerpt,
 * day, place, scope and source of both ends, in the article for that relation.
 */
function inspectionVerdict(html, research) {
  const shown = new Map(articles(html).map((part) => [part.slice(1, part.indexOf('"', 1)), part]));
  const records = Object.values(research.evidence.records).filter((record) => shown.has(record.token));
  const wants = records.flatMap((record) => [
    [record.token, "scope", record.scope],
    ...record.citations.flatMap((cite) => ["source_url", "published_on", "excerpt"].map((field) => [record.token, `${cite.endpoint}.${field}`, cite[field]])),
  ]);
  const differences = wants.filter(([token, , value]) => !shown.get(token).includes(value)).map(([token, field]) => `${token} ${field}`);
  return { relations: shown.size, facts: wants.length, differences, verdict: differences.length ? "refuse" : "pass" };
}

test("a partial relation shows the kind, both days, the scope and both cited excerpts", () => {
  const html = inspected("request:req1");
  const [part, whole] = articles(html);
  assert.match(part, /data-relation-kind="answers_part" data-relation-side="out"/);
  assert.ok(part.includes("Answer printed against part of this request"));
  assert.ok(text(part).includes("Took effect 2026-05-12 Known since 2026-06-30"));
  assert.ok(part.includes("The lighting part has no answer."));
  assert.ok(part.includes(RELATION_STRINGS.relation_partial));
  assert.equal(whole.includes(RELATION_STRINGS.relation_partial), false, "complete coverage has no partial note");
  assert.match(part, /<details><summary/);
  assert.match(part, /href="https:\/\/records\.example\.org\/req1"[\s\S]*href="https:\/\/records\.example\.org\/ans1"/);
  assert.ok(text(part).includes("Page 3") && text(part).includes("Row 12"));
});

test("a bundle is followed from the award back to a solicitation and returns to the scope", () => {
  const award = inspected("purchase:awd1", "&cx_return=%2Fbrowse%2Fcontracts%2F%3Fq%3Dgarden");
  assert.equal(articles(award).length, 2);
  assert.match(award, /data-relation-kind="documented_bundle" data-relation-side="in"/);
  const href = award.match(/data-relation-open="out" href="([^"]*sol2[^"]*)"/)[1].replaceAll("&amp;", "&");
  const next = new URL(href, "https://example.org");
  assert.equal(next.searchParams.get("cx_from"), "purchase:sol2");
  assert.equal(next.searchParams.get("cx_return"), "/browse/contracts/?q=garden");
  assert.equal(next.searchParams.get("q"), "garden");
  const solicitation = browse(attached, next.search);
  assert.equal(articles(solicitation).length, 1);
  assert.match(solicitation, /data-relation="ev4" data-relation-kind="documented_bundle" data-relation-side="out"/);
  assert.match(solicitation, /data-relation-return href="\/browse\/contracts\/\?q=garden"/);
});

test("a replaced clause shows the earlier words before the replacing words from either end", () => {
  for (const from of ["clause:cls1", "clause:cls2"]) {
    const words = text(inspected(from));
    assert.ok(words.indexOf("Earlier words") < words.indexOf("Bids are due in thirty days."));
    assert.ok(words.indexOf("Bids are due in thirty days.") < words.indexOf("Replacing words"));
    assert.ok(words.indexOf("Replacing words") < words.indexOf("bids are due in sixty days."));
  }
  assert.ok(inspected("clause:cls1").includes("Replaced by an addendum"));
  assert.ok(inspected("clause:cls2").includes("Earlier wording this addendum replaced"));
});

test("a clause pair published the other way round keeps its words with its days", () => {
  const { research } = structuredClone(attached);
  const cites = research.evidence.records.ev5.citations;
  [cites[0].published_on, cites[1].published_on] = [cites[1].published_on, cites[0].published_on];
  const words = text(renderRelationInspection(inspectRelations(research, { from: "clause:cls1" })));
  assert.ok(words.indexOf("Earlier words") < words.indexOf("sixty days"));
  assert.ok(words.indexOf("sixty days") < words.indexOf("Replacing words"));
});

test("two relations between the same records are not shown as a conflict", () => {
  assert.ok(attached.research.rows.some((row) => row.conflict));
  const html = inspected("request:req1");
  assert.equal(articles(html).length, 2);
  assert.doesNotMatch(html, /conflict/i);
});

test("a payload without verified evidence renders the same bytes as before", () => {
  const { research } = attached;
  const without = {
    unavailable: { ...research, status: "unavailable", rows: [] },
    refused: { ...research, status: "refused" },
    no_evidence: { ...research, evidence: undefined },
    other_evidence: { ...research, evidence: { ...research.evidence, schema: "other.v1" } },
    no_record_for_token: { ...research, evidence: { ...research.evidence, records: {} } },
    inherited_name: { ...research, rows: research.rows.map((row) => ({ ...row, value: "constructor" })) },
  };
  for (const query of ["", "q=garden", "cx_from=request%3Areq1", "cx_from=purchase%3Aawd1&cx_dir=in", "cx_from=bad"]) {
    const before = browse(cases.payload, query);
    assert.doesNotMatch(before, /relations-inspection|browse-relation-tools/);
    for (const [name, value] of Object.entries(without)) {
      assert.equal(browse({ ...cases.payload, research: value }, query), before, `${name} ${query}`);
    }
  }
});

test("a hand-made relation link is not a second way in", () => {
  const connections = { links: [{ from: "request:req1", to: "answer:ans1", kind: "answers_part" }] };
  const html = renderBrowseView(buildBrowseView("contracts", cases.payload, new URLSearchParams("cx_from=request%3Areq1"), { route: "/browse/contracts/", connections }));
  assert.equal(articles(html).length, 0);
});

test("a record whose own relations did not load keeps its source and a retry", () => {
  const research = { ...attached.research, rows: attached.research.rows.filter((row) => row.row_id !== "ev5.in") };
  const html = browse({ ...cases.payload, research }, "q=garden&cx_from=clause%3Acls2");
  assert.match(html, /data-relations-inspection="not_loaded"/);
  assert.match(html, /data-relation-source href="https:\/\/records\.example\.org\/cls2"/);
  assert.match(html, /data-relation-retry href="[^"]*cx_from=clause%3Acls2/);
  assert.equal(inspectRelations(research, { from: "clause:other" }), null);
});

test("a record link that does not answer never leaves the page", async () => {
  const went = [];
  const page = (answer) => {
    const status = { children: [], replaceChildren(...nodes) { this.children = nodes; } };
    const source = { cloneNode: () => ({ original: true }) };
    const article = { querySelector: (query) => (query === "[data-relation-status]" ? status : source) };
    const node = () => ({ dataset: {}, addEventListener(_type, run) { this.run = run; } });
    return {
      status,
      link: { href: "/browse/contracts/?cx_from=x", dataset: { relationOpen: "out" }, closest: () => article },
      view: { document: { createElement: node }, location: { assign: (href) => went.push(href) }, fetch: answer },
    };
  };
  for (const answer of [async () => ({ ok: false }), async () => { throw new Error("offline"); }]) {
    const { status, link, view } = page(answer);
    assert.equal(await openRecord(view, link), false);
    assert.deepEqual([status.children[0].textContent, status.children[1].original, status.children[3].textContent],
      [RELATION_STRINGS.relation_failed, true, RELATION_STRINGS.relation_retry]);
  }
  assert.deepEqual(went, []);
  const { link, view } = page(async () => ({ ok: true }));
  assert.equal(await openRecord(view, link), true);
  assert.deepEqual(went, ["/browse/contracts/?cx_from=x"]);
  assert.equal(installRelationInspection({ document: { querySelector: () => null } }), false);
});

test("a broken comparison is refused with the same counts and differences each time", () => {
  const { research } = attached;
  const render = (from, source) => renderRelationInspection(inspectRelations(source, { from }));
  assert.deepEqual(inspectionVerdict(render("purchase:awd1", research), research),
    { relations: 2, facts: 14, differences: [], verdict: "pass" });
  const broken = structuredClone(research);
  broken.evidence.records.ev3.citations[0].excerpt = "P-7 Repair of garden";
  broken.evidence.records.ev4.citations[1].source_url = "https://records.example.org/other";
  const runs = [1, 2].map(() => inspectionVerdict(render("purchase:awd1", broken), research));
  assert.deepEqual(runs[0], { relations: 2, facts: 14, differences: ["ev3 out.excerpt", "ev4 in.source_url"], verdict: "refuse" });
  assert.deepEqual(runs[0], runs[1]);
});

test("source text is escaped and a long list is counted, not cut silently", () => {
  const research = structuredClone(attached.research);
  research.evidence.records.ev5.citations[0].excerpt = '<img src=x onerror="x">';
  assert.equal(renderRelationInspection(inspectRelations(research, { from: "clause:cls1" })).includes("<img"), false);
  const one = inspectRelations(attached.research, { from: "clause:cls1" });
  const many = { ...one, relations: Array.from({ length: MAX_LISTED_RELATIONS + 3 }, () => one.relations[0]) };
  const html = renderRelationInspection(many);
  assert.equal(articles(html).length, MAX_LISTED_RELATIONS);
  assert.ok(text(html).includes("More relations not listed here: 3"));
});

test("every string is in every language and none claims delivery, eligibility or cause", () => {
  // Words that would assert it, per language, as they would be written in a label.
  const claims = {
    en: /fulfill?ed|deliver|completed|satisf|eligib|qualif|because|caused|led to|resulted|score|grade|likely|follow/i,
    es: /cumplid|entregad|completad|satisfech|elegib|califica|porque|causó|provoc|resultado|probable/i,
    "zh-Hans": /已完成|已满足|履行|交付|资格|因为|导致|造成|评分|可能/,
    ru: /выполнен|доставлен|завершен|удовлетвор|право на участие|потому|причин|привел|вероятн/i,
    bn: /পূরণ|সরবরাহ|সম্পন্ন|যোগ্য|কারণ|সম্ভবত/,
    ht: /akonpli|livre|satisfè|kalifye|elijib|paske|lakòz|pwobab/i,
    ko: /이행|납품|완료|충족|자격|때문|원인|초래|아마/,
    fr: /satisfait|livré|rempli|achevé|éligib|admissib|parce que|causé|entraîné|probable/i,
    pl: /spełnion|dostarczon|zrealizowan|ukończon|uprawnion|kwalifik|ponieważ|spowodow|prawdopodob/i,
    ar: /تم تنفيذ|تسليم|اكتمل|استوفى|مؤهل|أهلية|بسبب|أدى إلى|محتمل/,
    ur: /مکمل|فراہم|پورا|اہل |اہلیت|کیونکہ|وجہ سے|نتیجے|ممکنہ/,
  };
  assert.deepEqual(Object.keys(claims), LANGUAGES);
  const english = dictionary("en");
  assert.deepEqual(english, { ...RELATION_STRINGS });
  for (const language of LANGUAGES) {
    const strings = dictionary(language);
    assert.deepEqual(Object.keys(strings), Object.keys(RELATION_STRINGS), language);
    for (const [key, value] of Object.entries(strings)) {
      assert.doesNotMatch(value, claims[language], `${language} ${key}`);
      if (language !== "en") assert.notEqual(value, english[key], `${language} ${key}`);
    }
  }
  const pages = ["request:req1", "answer:ans1", "purchase:awd1", "purchase:sol1", "clause:cls1"]
    .map((from) => text(inspected(from).split("data-relations-inspection")[1]));
  for (const page of pages) assert.doesNotMatch(page, claims.en);
});

test("the build step attaches both ends once, within its bound, and writes no empty extension", () => {
  assert.deepEqual(attached.research.counts, { returned: 10, records: 8 });
  assert.equal(relationsIn(attached.research).length, 10);
  assert.deepEqual([attached.research.evidence.relations, attached.research.evidence.independent_roots], [5, 5]);
  assert.equal(attachBrowseRelations(cases.payload, state, { records: ["plain1"] }), cases.payload);
  const narrow = attachBrowseRelations(cases.payload, state, { records: ["cls1"] }).research;
  assert.deepEqual(Object.keys(narrow.evidence.records), ["ev5"]);
  assert.throws(() => attachBrowseRelations(cases.payload, state, { records: Array.from({ length: MAX_BROWSE_RECORDS + 1 }, (_, index) => `r${index}`) }), /at most 50/);
  const none = attachBrowseRelations(cases.payload, emptyRelationReadState(), { records: ["req1"] }).research;
  assert.notEqual(none.status, "ok");
  assert.deepEqual([none.rows, relationsIn(none)], [[], []]);
});

test("a single keyed read attached as the reads module does it renders too", () => {
  const read = readRelationProjection(state, { family: "ri_clause", direction: "out", entity_id: "cls1" });
  const payload = attachRelationProjection(cases.payload, read, { surface: "facet" });
  assert.equal(articles(browse(payload, "cx_from=clause%3Acls1")).length, 1);
  assert.equal(relationRecordRef("ri_clause", "out", "notice:abc"), "notice:abc");
});

test("the command writes the Browse payload beside its verdict", () => {
  const dir = mkdtempSync(join(tmpdir(), "relations-inspect-"));
  try {
    for (const name of ["release", "projection", "payload"]) writeFileSync(join(dir, `${name}.json`), JSON.stringify(cases[name]));
    const input = (name) => [`--${name}`, join(dir, `${name}.json`)];
    const run = (...extra) => spawnSync(process.execPath, ["tools/build_relations_reads.mjs", ...input("release"), ...input("projection"), ...input("payload"), ...extra], { cwd: ROOT, encoding: "utf8" });
    const done = run("--out", dir, ...RECORDS.flatMap((id) => ["--record", id]));
    assert.equal(done.status, 0, done.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "browse_payload.json"), "utf8")), JSON.parse(JSON.stringify(attached)));
    assert.notEqual(run("--out", dir).status, 0, "a payload needs its records named");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the browser loads the inspection without Node, a contract or the reads module", () => {
  const site = join(ROOT, "site");
  const source = readFileSync(join(site, "relations_inspection.mjs"), "utf8");
  assert.doesNotMatch(source, /^\s*import\b|\bimport\(|\brequire\(/m);
  const published = publicSitePayloadFiles(site).map((file) => file.relativePath);
  assert.ok(published.includes("relations_inspection.mjs"));
  // The section names its own module, so the graph starts from a rendered page.
  const dir = mkdtempSync(join(tmpdir(), "relations-inspect-graph-"));
  try {
    writeFileSync(join(dir, "index.html"), `<!doctype html><body>${inspected("request:req1")}</body>`);
    const page = discoverClientModuleGraph({ rootDir: dir, sourceRoots: [site] });
    assert.deepEqual([[...page.modules.keys()], page.missing], [["/relations_inspection.mjs"], []]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const whole = [...discoverClientModuleGraph({ rootDir: site, sourceRoots: [site, ROOT] }).modules.keys()];
  assert.equal(whole.some((path) => /relations_reads|relations_handoff/.test(path)), false);
});

test("the fixture is small, synthetic and unchanged by a second reading", () => {
  assert.ok(readFileSync(CASES).length <= 50_000);
  assert.ok(cases.projection.evidence.flatMap((record) => record.citations).every((cite) => new URL(cite.source_url).hostname === "records.example.org"));
  assert.deepEqual(attachBrowseRelations(cases.payload, state, { records: RECORDS }), attached);
});
