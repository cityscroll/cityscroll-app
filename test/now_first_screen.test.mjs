// The Now page opens on a record, and repeated bids that differ only by place
// stay one card until the reader asks for each one.
//
//   node --test test/now_first_screen.test.mjs

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { readFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, extname } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { buildNowSurface, nowDataDay } from "../site/now_surface.mjs";
import { groupConsecutivePlaceRepeats } from "../site/now_record_card.mjs";
import { buildNowDocument, renderNowBuildView } from "../site/primary_document_view.mjs";
import { renderNowSurface } from "../site/now_view.mjs";

const require = createRequire(import.meta.url);
const TODAY = "2026-12-27";
const BEFORE_HEIGHT = 7899;
const HEIGHT_LIMIT = Math.floor(BEFORE_HEIGHT * 2 / 3);

globalThis.window = globalThis;
globalThis.localStorage = { getItem: () => "en", setItem: () => {} };
globalThis.location = { search: "", href: "https://cityscroll.org/now/" };
globalThis.announce = () => {};
require("../site/i18n.js");
const STRINGS = globalThis.STRINGS.en;
const box = { innerHTML: "" };
globalThis.$ = () => box;

// The nightly refresh rewrites the site's copies of these files, so the page
// is built from copies taken on 2026-12-29. The meeting notices keep only the
// five rows the page's records and counts are drawn from.
function frozenSource(name) {
  return JSON.parse(readFileSync(new URL(`./fixtures/now-first-screen/${name}.json`, import.meta.url), "utf8"));
}

function frozenSources() {
  const money = frozenSource("money_default_open");
  const land = frozenSource("land_upcoming_hearings");
  const meetings = frozenSource("meeting_notice_materialization");
  return {
    money,
    staffing: { exams: [], generated_at: money.generated_at, status: "available" },
    rules: { rules: [], status: "unavailable", reason: "not_in_snapshot" },
    property: { properties: [], status: "unavailable", reason: "not_in_snapshot" },
    meetings: { hearings: meetings.rows || meetings.hearings || [] },
    land,
    consultations: { consultations: [] },
  };
}

const rail = () => [{ type: "bid_checklist", delivery: "local" }];

function visibleWords(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<style[\s\S]*?<\/style>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

function item(overrides) {
  return {
    id: "money:1",
    lane: "act_by",
    kind: "bid",
    title: "Queens Street Tree Planting FY27 CB 12",
    agency: "Parks and Recreation",
    domain: "money",
    notice_type: "Solicitation",
    category: "Construction/Construction Services",
    selection_method: "Competitive Sealed Bids",
    action: { type: "bid_checklist" },
    time: { value: "2026-12-29T10:30:00.000", day: "2026-12-29", basis: "published_deadline", verified: true, precision: "day" },
    place: { scope: "unlocated", boroughs: [], community_districts: [], council_districts: [] },
    cancelled: false,
    ...overrides,
  };
}

test("consecutive bids that differ only by board or borough become one group", () => {
  const surface = buildNowSurface(frozenSources(), { today: TODAY, compileActionRail: rail });
  const groups = groupConsecutivePlaceRepeats(surface.act_by.dated).filter((entry) => entry.type === "group");
  assert.equal(groups.length, 2);
  assert.equal(groups[0].items.length, 4);
  assert.equal(groups[0].where, "board");
  assert.equal(groups[0].subject, "street tree planting FY27");
  assert.equal(groups[1].items.length, 3);
  assert.equal(groups[1].where, "borough_and_board");
  assert.equal(groupConsecutivePlaceRepeats(surface.happening_soon.items).filter((entry) => entry.type === "group").length, 0);
  assert.equal(surface.act_by.dated.length + surface.happening_soon.items.length, 32);
});

test("records that are not the same work, or that do not differ by place, stay separate", () => {
  const hearings = groupConsecutivePlaceRepeats([
    item({ id: "land:a", lane: "happening_soon", kind: "hearing", domain: "land", title: "Cypress Avenue rezoning", time: { value: "2027-01-04T05:00:00.000Z", day: "2027-01-04", basis: "published_zap_event", verified: true } }),
    item({ id: "land:b", lane: "happening_soon", kind: "hearing", domain: "land", title: "East 56th Street demapping", time: { value: "2027-01-04T05:00:00.000Z", day: "2027-01-04", basis: "published_zap_event", verified: true } }),
  ]);
  assert.equal(hearings.filter((entry) => entry.type === "group").length, 0);

  const twins = groupConsecutivePlaceRepeats([
    item({ id: "money:a", title: "Various Open Top Containers and Dolly", request_id: "2700021" }),
    item({ id: "money:b", title: "Various Open Top Containers and Dolly", request_id: "2700022" }),
  ]);
  assert.equal(twins.filter((entry) => entry.type === "group").length, 0);

  const bridge = groupConsecutivePlaceRepeats([
    item({ id: "money:q1", title: "Queensboro Bridge lighting FY27" }),
    item({ id: "money:q2", title: "Queensboro Tunnel lighting FY27" }),
  ]);
  assert.equal(bridge.filter((entry) => entry.type === "group").length, 0);
});

test("the built page and the repaint use the same words, and every record stays reachable", () => {
  const sources = frozenSources();
  const surface = buildNowSurface(sources, { today: TODAY, compileActionRail: rail });
  const built = renderNowBuildView(sources, TODAY, STRINGS);
  box.innerHTML = "";
  // The page repaints with the day its data was read, as site/now_view.mjs does.
  renderNowSurface(surface, { dataDay: nowDataDay(sources) });
  assert.equal(visibleWords(box.innerHTML), visibleWords(built.replace(/\sdata-build-rendered="now"/, "").replace(/\sdata-generated-for="[^"]*"/, "")));

  const ids = [...surface.act_by.dated, ...surface.act_by.open_without_date, ...surface.happening_soon.items].map((row) => row.id);
  for (const id of ids) {
    assert.match(built, new RegExp(`data-now-item="${id}"`));
    assert.match(box.innerHTML, new RegExp(`data-now-item="${id}"`));
  }
  assert.match(built, /data-now-group="4"/);
  assert.match(built, /data-now-group="3"/);
  assert.match(built, /4 street tree planting FY27 bids, by board/);
  assert.match(built, /3 street tree planting FY27 bids, by borough and board/);
  assert.match(built, /Show all 4/);
  assert.match(built, /Show all 3/);
  assert.doesNotMatch(built, /<dt>Notice<\/dt>/);
  assert.doesNotMatch(built, /<dt>PIN<\/dt>/);
  assert.doesNotMatch(box.innerHTML, /<dt>Notice<\/dt>/);
  assert.doesNotMatch(box.innerHTML, /<dt>PIN<\/dt>/);

  const beforeFirst = built.slice(0, built.indexOf("data-now-item"));
  assert.match(beforeFirst, /<h2>Now<\/h2>/);
  assert.match(beforeFirst, new RegExp(`<p>${STRINGS.now_deck}</p>`));
  assert.match(beforeFirst, /Email me these/);
  assert.doesNotMatch(beforeFirst, /About the data/);
  assert.doesNotMatch(beforeFirst, /Keep following this selection/);
  assert.match(built, /<details class="now-lane-details">/);
  assert.match(built, /Browse CityScroll/);
});

const MIME = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".svg": "image/svg+xml" };

function chromeDump(chrome, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(chrome, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    // Kept so a failure says what Chrome was doing, not only that it stopped.
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`chrome timed out; stderr: ${err.slice(-2000)}`));
    }, 20000);
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`chrome exited ${code}; stderr: ${err.slice(-2000)}`));
    });
  });
}

function serveSite(root) {
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "") || "index.html";
    const path = join(root, relative);
    if (!path.startsWith(root) || !existsSync(path)) {
      response.writeHead(404);
      response.end("missing");
      return;
    }
    response.writeHead(200, { "content-type": MIME[extname(path)] || "application/octet-stream" });
    response.end(readFileSync(path));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

test("on a phone the first record is on the first screen and the page is a third shorter", async () => {
  const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  if (!existsSync(chrome)) return;
  const root = dirname(fileURLToPath(new URL("../site/index.html", import.meta.url)));
  const shell = readFileSync(join(root, "index.html"), "utf8");
  const page = buildNowDocument(shell, frozenSources(), { today: TODAY, strings: STRINGS });
  const probe = `<script>window.addEventListener("load",()=>{
    const card=document.querySelector("[data-now-item], [data-now-group]");
    const top=card?Math.round(card.getBoundingClientRect().top+window.scrollY):null;
    const selector=["a[href]","button:not([disabled])","summary","[tabindex]:not([tabindex='-1'])"].join(",");
    const rendered=el=>{const style=getComputedStyle(el);const rect=el.getBoundingClientRect();const closed=el.closest("details:not([open])");if(closed&&!closed.querySelector("summary")?.contains(el))return false;return style.display!=="none"&&style.visibility!=="hidden"&&rect.width>0&&rect.height>0;};
    const hidden=[];
    for(const el of [...document.querySelectorAll(selector)].filter(rendered)){
      el.focus({preventScroll:false});
      let exposed=false;
      for(const rect of el.getClientRects()){
        const left=Math.max(0,rect.left),right=Math.min(innerWidth,rect.right),t=Math.max(0,rect.top),bottom=Math.min(innerHeight,rect.bottom);
        if(right<=left||bottom<=t)continue;
        const xs=[left+1,(left+right)/2,right-1],ys=[t+1,(t+bottom)/2,bottom-1];
        if(xs.some(x=>ys.some(y=>{const hit=document.elementFromPoint(x,y);return hit===el||(hit&&el.contains(hit));}))){exposed=true;break;}
      }
      if(!exposed)hidden.push((el.innerText||el.getAttribute("aria-label")||el.className||el.tagName).trim().slice(0,60));
    }
    document.documentElement.setAttribute("data-measure",JSON.stringify({height:document.documentElement.scrollHeight,top,hidden}));
  });</script>`;
  const file = join(root, "_now_measure.html");
  writeFileSync(file, page.replace("</body>", `${probe}</body>`));
  const server = await serveSite(root);
  try {
    const { port } = server.address();
    const html = await chromeDump(chrome, [
      "--headless=new", "--disable-gpu", "--window-size=375,812", "--virtual-time-budget=8000", "--dump-dom",
      `http://127.0.0.1:${port}/_now_measure.html`,
    ]);
    const raw = html.match(/data-measure="([^"]+)"/)?.[1]?.replaceAll("&quot;", '"');
    assert.ok(raw, "phone measurement");
    const measured = JSON.parse(raw);
    assert.ok(measured.top <= 400, `first record at ${measured.top}px`);
    assert.ok(measured.height <= HEIGHT_LIMIT, `page height ${measured.height}px, limit ${HEIGHT_LIMIT}px, before ${BEFORE_HEIGHT}px`);
    assert.deepEqual(measured.hidden, [], "every rendered focus target stays exposed");
  } finally {
    server.close();
    rmSync(file, { force: true });
  }
});
