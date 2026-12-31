// 'Add to a thread' control on lead and case pages: link-first no-script href,
// signed-out message + return-to-page sign-in link, and signed-in chooser +
// 'New thread' pinning only the lead or case address.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import { test } from "node:test";

import {
  THREAD_PAGE_BASE_PATH,
  addToThreadHref,
  renderAddToThreadControl,
} from "../site/add_to_thread.mjs";
import { renderCasePage } from "../site/case_page.mjs";
import { renderLeadDetailPage } from "../site/lead_page.mjs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const committedLeads = JSON.parse(read("site/data/leads.json"));
const clientScript = read("site/add_to_thread_client.mjs");

const SAMPLE_CASE_RESULT = {
  availability: "complete",
  case: {
    schema: "cityscroll.lead_case.v1",
    id: "crol-900001001",
    lead: "comment-under-7-days",
    mismatch_kind: "Dates out of order",
    statement: "Notice printed 2026-12-16 with comments closing 2026-12-18.",
    label: "accepted",
    sides: [
      {
        record_kind: "Notices",
        source: "City Record Online",
        publisher: "DCAS",
        record_url: "https://a856-cityrecord.nyc.gov/RequestDetail/900001001",
        read_on: "2026-12-29",
        fields: [
          { name: "printed_on", label: "Printed", value: "2026-12-16" },
          { name: "comments_close", label: "Comments close", value: "2026-12-18" },
        ],
      },
    ],
    differs: ["printed_on", "comments_close"],
    timeline: [
      { date: "2026-12-16", event: "Printed", source: "City Record Online" },
      { date: "2026-12-18", event: "Comments close", source: "City Record Online" },
    ],
    searched: [],
    ordinary_explanation: "Some notices carry corrected dates.",
    would_settle_it: "The original notice.",
    sources: [{ source: "City Record Online", publisher: "DCAS", url: "https://data.cityofnewyork.us/d/dg92-zbpx", read_on: "2026-12-29" }],
  },
};

test("Add to a thread control is link-first and present on both lead and case pages", () => {
  const leadHref = addToThreadHref("https://cityscroll.org/leads/comment-under-7-days");
  assert.equal(leadHref, `${THREAD_PAGE_BASE_PATH}?pin=https%3A%2F%2Fcityscroll.org%2Fleads%2Fcomment-under-7-days`);

  const leadHtml = renderLeadDetailPage(committedLeads, "comment-under-7-days");
  assert.match(leadHtml, /data-add-to-thread/);
  assert.match(leadHtml, /Add to a thread/);
  assert.match(leadHtml, /src="\/add_to_thread_client\.mjs"/);
  assert.match(leadHtml, /data-pin-address="https:\/\/cityscroll\.org\/leads\/comment-under-7-days"/);

  const caseHtml = renderCasePage(SAMPLE_CASE_RESULT);
  assert.match(caseHtml, /data-add-to-thread/);
  assert.match(caseHtml, /Add to a thread/);
  assert.match(caseHtml, /src="\/add_to_thread_client\.mjs"/);
  assert.match(caseHtml, /data-pin-address="https:\/\/cityscroll\.org\/case\/crol-900001001"/);

  const snippet = renderAddToThreadControl({ address: "https://cityscroll.org/case/crol-900001001" });
  assert.match(snippet, /href="\/procurement\/research\/notebook\?pin=https%3A%2F%2Fcityscroll\.org%2Fcase%2Fcrol-900001001"/);
  assert.match(leadHtml, /data-session-url="\/session"/);
  assert.match(caseHtml, /data-session-url="\/session"/);
  assert.doesNotMatch(leadHtml, /data-resources-url/);
  assert.doesNotMatch(`${leadHtml}\n${caseHtml}\n${clientScript}`, /wincitywork/);
  assert.doesNotMatch(`${leadHtml}\n${caseHtml}\n${clientScript}`, /\/wcw\//);

  const bridged = renderAddToThreadControl({
    address: "https://cityscroll.org/leads/comment-under-7-days",
    externalBridge: {
      procurement: {
        id: "threads",
        label: "Threads",
        basePath: "/procurement/research/notebook",
        threadResourcesPath: "/account/thread-resources",
        threadSessionPath: "https://evil.example/session",
      },
    },
  });
  assert.match(bridged, /data-resources-url="\/account\/thread-resources"/);
  assert.match(bridged, /data-session-url="\/session"/);
  assert.doesNotMatch(bridged, /evil\.example/);
});

let playwright = null;
try {
  playwright = await import("playwright");
} catch {
  playwright = null;
}

test("browser check: no-script, signed-out, and signed-in (chooser + New thread) paths", { skip: playwright ? false : "playwright unavailable" }, async () => {
  const sessionPath = "/account/thread-session";
  const resourcesPath = "/account/thread-resources";
  const previousBridge = globalThis.__CITYSCROLL_EXTERNAL_BRIDGES__;
  globalThis.__CITYSCROLL_EXTERNAL_BRIDGES__ = {
    procurement: {
      id: "threads",
      label: "Threads",
      basePath: "/procurement/research/notebook",
      threadSessionPath: sessionPath,
      threadResourcesPath: resourcesPath,
    },
  };
  const leadHtml = renderLeadDetailPage(committedLeads, "comment-under-7-days");
  const pinnedBodies = [];
  let signedIn = false;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/leads/comment-under-7-days") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(leadHtml);
      return;
    }
    if (url.pathname === "/add_to_thread_client.mjs") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" }).end(clientScript);
      return;
    }
    if (url.pathname === "/cite_or_reproduce_client.mjs") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" }).end("");
      return;
    }
    if (url.pathname === sessionPath) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, recognized: signedIn }));
      return;
    }
    if (url.pathname === resourcesPath && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        payload: {
          notebooks: {
            "short-comments": { title: "Short comment windows" },
            "agency-delays": { title: "Agency delays" },
          },
        },
      }));
      return;
    }
    if (url.pathname === resourcesPath && req.method === "POST") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      pinnedBodies.push(parsed);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        ok: true,
        threadId: parsed.threadId || "new-investigation",
      }));
      return;
    }
    if (url.pathname === THREAD_PAGE_BASE_PATH) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><html><body><h1>Thread Pin Target</h1><p id="pin">${url.searchParams.get("pin") || ""}</p></body></html>`);
      return;
    }
    res.writeHead(404).end("not found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await playwright.chromium.launch();

  try {
    // 1. No-script path: plain link navigates with ONLY the lead address.
    const noJsCtx = await browser.newContext({ javaScriptEnabled: false });
    const noJsPage = await noJsCtx.newPage();
    await noJsPage.goto(`${origin}/leads/comment-under-7-days`);
    await noJsPage.click("[data-add-to-thread]");
    await noJsPage.waitForURL("**/procurement/research/notebook?pin=*");
    const pinParam = new URL(noJsPage.url()).searchParams;
    assert.deepEqual([...pinParam.keys()], ["pin"]);
    assert.equal(pinParam.get("pin"), "https://cityscroll.org/leads/comment-under-7-days");
    await noJsCtx.close();

    // 2. Signed-out path: explains in one line that threads are private and need a free account + return link.
    signedIn = false;
    const outCtx = await browser.newContext();
    const outPage = await outCtx.newPage();
    await outPage.goto(`${origin}/leads/comment-under-7-days`);
    await outPage.click("[data-add-to-thread]");
    await outPage.waitForSelector("[data-thread-signed-out]");
    const outText = await outPage.textContent("[data-thread-signed-out]");
    assert.match(outText, /Threads are private and need a free account\./);
    const signinHref = await outPage.getAttribute("[data-thread-signin-link]", "href");
    assert.match(signinHref, /next=%2Fleads%2Fcomment-under-7-days/);
    await outCtx.close();

    // 3. Signed-in path: opens chooser + 'New thread', pins ONLY the address, confirms in place.
    signedIn = true;
    const inCtx = await browser.newContext();
    const inPage = await inCtx.newPage();
    await inPage.goto(`${origin}/leads/comment-under-7-days`);
    await inPage.click("[data-add-to-thread]");
    await inPage.waitForSelector("[data-thread-chooser-list]");
    await inPage.click('[data-thread-choice="short-comments"]');
    await inPage.waitForSelector("[data-thread-pin-confirmed]");
    assert.match(await inPage.textContent("[data-thread-pin-confirmed]"), /Added to Short comment windows\./);
    assert.equal(pinnedBodies.length, 1);
    assert.deepEqual(pinnedBodies[0], {
      kind: "research_notebook",
      action: "pin_address",
      threadId: "short-comments",
      address: "https://cityscroll.org/leads/comment-under-7-days",
    });

    // Also test 'New thread' flow on a fresh click.
    await inPage.goto(`${origin}/leads/comment-under-7-days`);
    await inPage.click("[data-add-to-thread]");
    await inPage.waitForSelector("[data-thread-new-form]");
    await inPage.fill('[data-thread-new-form] input[name="title"]', "New investigation");
    await inPage.click('[data-thread-new-form] button[type="submit"]');
    await inPage.waitForSelector("[data-thread-pin-confirmed]");
    assert.equal(pinnedBodies.length, 2);
    assert.equal(pinnedBodies[1].address, "https://cityscroll.org/leads/comment-under-7-days");
    assert.equal(pinnedBodies[1].title, "New investigation");
    await inCtx.close();
  } finally {
    await browser.close();
    server.close();
    if (previousBridge === undefined) delete globalThis.__CITYSCROLL_EXTERNAL_BRIDGES__;
    else globalThis.__CITYSCROLL_EXTERNAL_BRIDGES__ = previousBridge;
  }
});
