import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { handleSubscribe } from "../src/subscribe.mjs";
import { handlePrivateStats, countSubscriptionBreakdown } from "../src/stats.mjs";
import { handleAdminStats, handleAdminSubs, renderAdminStatsPage } from "../src/admin.mjs";
import { listWatchesForEmail } from "../src/prefs.mjs";
import { compileSub } from "../src/lib/compile.mjs";
import { emailSubIndexKey } from "../src/lib/subscriptions.mjs";
import {
  buildFollowingViewModel,
  renderFollowingDocument,
  watchFromFollowingParams,
} from "../../site/following_view.mjs";
import {
  buildOpenContractsResult,
  parseContractsQuery,
} from "../../site/contracts_capability_page.mjs";

function makeKV(initial = {}) {
  const store = new Map(Object.entries(initial));
  const stats = { listCalls: 0, getCalls: 0, putCalls: 0 };
  return {
    store,
    stats,
    async get(key) {
      stats.getCalls += 1;
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value) {
      stats.putCalls += 1;
      store.set(key, String(value));
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix = "" } = {}) {
      stats.listCalls += 1;
      return {
        keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
      };
    },
  };
}

function makeEnv(kvOverrides = {}) {
  const SUBS = kvOverrides.SUBS || makeKV();
  const ALERT_STATE = kvOverrides.ALERT_STATE || makeKV();
  const NL_METER = kvOverrides.NL_METER || makeKV();
  return {
    TOKEN_SECRET: "test-secret-0123456789abcdef",
    RESEND_API_KEY: "re_test_key",
    ADMIN_KEY: "admin-secret",
    EXTERNAL_SIGNUP_SOURCES: "partner,partner-demo",
    EXTERNAL_BRIDGES_JSON: JSON.stringify({
      procurement: {
        label: "Partner Tool",
        basePath: "/partner/",
        returnFromParam: "partner",
        returnLabel: "← Return to Partner Tool",
      },
    }),
    SUBS,
    ALERT_STATE,
    NL_METER,
    _sent: [],
  };
}

async function mockSubscribe(env, body) {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("api.resend.com")) {
      env._sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: "email-1" }), { status: 200 });
    }
    return origFetch(url, init);
  };
  try {
    return await handleSubscribe(
      new Request("https://api.cityscroll.org/subscribe", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://cityscroll.org",
          "CF-Connecting-IP": "198.51.100.1",
        },
        body: JSON.stringify(body),
      }),
      env,
      { verifyTurnstile: async () => ({ ok: true }) },
    );
  } finally {
    globalThis.fetch = origFetch;
  }
}

test("POST /subscribe records configured external vs CityScroll signup attribution and exposes it on desk stats", async () => {
  const env = makeEnv();

  const extLive = await mockSubscribe(env, {
    email: "contractor@example.com",
    lens: "money",
    filter: { noticeType: "solicitation", agency: "Housing Authority", entity_refs_all: ["agency:id:housing-authority"] },
    freq: "weekly",
    source: "partner",
  });
  assert.equal(extLive.status, 200);
  const extLiveJson = await extLive.json();
  assert.equal(extLiveJson.source, "partner");
  assert.equal(extLiveJson.signup_channel, "partner");

  const extDemo = await mockSubscribe(env, {
    email: "demo-visitor@example.com",
    lens: "money",
    filter: { noticeType: "solicitation", agency: "Housing Authority", entity_refs_all: ["agency:id:housing-authority"] },
    freq: "weekly",
    source: "partner-demo",
  });
  assert.equal(extDemo.status, 200);
  assert.equal((await extDemo.json()).signup_channel, "partner");

  const csSub = await mockSubscribe(env, {
    email: "resident@example.com",
    lens: "money",
    filter: { noticeType: "solicitation" },
    freq: "daily",
    source: "unknown-spoofed-value",
  });
  assert.equal(csSub.status, 200);
  const csJson = await csSub.json();
  assert.equal(csJson.signup_channel, "cityscroll");

  // Desk JSON breakdown
  const breakdown = await countSubscriptionBreakdown(env);
  assert.equal(breakdown.active, 3);
  assert.equal(breakdown.accounts, 3);
  assert.deepEqual(breakdown.by_channel, {
    cityscroll: { active: 1, accounts: 1 },
    partner: { active: 2, accounts: 2 },
  });
  assert.deepEqual(breakdown.by_source, {
    cityscroll_default: 1,
    partner: 1,
    "partner-demo": 1,
  });

  // /admin/stats JSON & HTML desk view
  const statsRes = await handlePrivateStats(new Request("https://api.cityscroll.org/admin/stats"), env);
  const statsBody = await statsRes.json();
  assert.deepEqual(statsBody.subscriptions, { active: 3, accounts: 3 });
  assert.deepEqual(statsBody.subscription_channels.by_channel, breakdown.by_channel);
  const deskHtml = renderAdminStatsPage(statsBody);
  assert.match(deskHtml, /Subscriptions by channel/);
  assert.match(deskHtml, /partner/);
  assert.match(deskHtml, /partner-demo/);

  // /admin/subs roster includes signup_channel and by_channel
  const subsRes = await handleAdminSubs(new Request("https://api.cityscroll.org/admin/subs?key=admin-secret"), env);
  const subsBody = await subsRes.json();
  assert.deepEqual(subsBody.by_channel, breakdown.by_channel);
  const extRows = subsBody.subs.filter((row) => row.signup_channel === "partner");
  assert.equal(extRows.length, 2);
});

test("listWatchesForEmail builds and uses per-email KV secondary index to avoid O(N) scans", async () => {
  const SUBS = makeKV({
    "sub:other-1": JSON.stringify({ email: "other1@example.com", lens: "money", filter: {}, freq: "weekly", createdAt: "2026-12-01T00:00:00Z" }),
    "sub:other-2": JSON.stringify({ email: "other2@example.com", lens: "land", filter: {}, freq: "daily", createdAt: "2026-12-02T00:00:00Z" }),
    "sub:mine-1": JSON.stringify({ email: "james@example.com", lens: "money", filter: { noticeType: "solicitation" }, freq: "weekly", createdAt: "2026-12-03T00:00:00Z" }),
  });
  const env = makeEnv({ SUBS });

  // First call: cold scan populates index
  const first = await listWatchesForEmail(env, "james@example.com");
  assert.equal(first.length, 1);
  assert.equal(first[0].key, "sub:mine-1");
  const idxKey = await emailSubIndexKey("james@example.com");
  assert.deepEqual(JSON.parse(SUBS.store.get(idxKey)), ["sub:mine-1"]);

  // Second call: O(1) indexed lookup, zero SUBS.list calls, never reads other users' keys
  const listsBefore = SUBS.stats.listCalls;
  const getsBefore = SUBS.stats.getCalls;
  const second = await listWatchesForEmail(env, "james@example.com");
  assert.equal(second.length, 1);
  assert.equal(SUBS.stats.listCalls, listsBefore, "indexed read must not call SUBS.list");
  assert.equal(SUBS.stats.getCalls - getsBefore, 2, "only reads the index key + 1 watch key");

  // New subscription appends to the existing index automatically
  const subRes = await mockSubscribe(env, {
    email: "james@example.com",
    lens: "money",
    filter: { noticeType: "solicitation", agency: "Housing Authority", entity_refs_all: ["agency:id:housing-authority"] },
    freq: "weekly",
    source: "partner",
  });
  assert.equal(subRes.status, 200);
  const listsBeforeThird = SUBS.stats.listCalls;
  const third = await listWatchesForEmail(env, "james@example.com");
  assert.equal(third.length, 2);
  assert.equal(SUBS.stats.listCalls, listsBeforeThird, "still uses index after adding a watch");
});

test("Following upgrades NYCHA agency alias to canonical entity_refs_all, compiles cleanly, and renders compact handoff with configured return link", () => {
  const params = new URLSearchParams({
    lens: "money",
    filter: JSON.stringify({ noticeType: "solicitation", agency: "New York City Housing Authority" }),
    freq: "weekly",
    from: "/partner/demo#alerts",
  });
  const parsed = watchFromFollowingParams(params);
  assert.equal(parsed.lens, "money");
  assert.deepEqual(parsed.filter.entity_refs_all, ["agency:id:housing-authority"]);
  assert.equal(parsed.originRoute, "/partner/demo");

  const compiled = compileSub({ lens: parsed.lens, filter: parsed.filter }, "2026-12-09");
  assert.ok(compiled, "canonicalized NYCHA solicitation watch must compile");
  assert.match(compiled.params.$where, /Housing Authority/);
  assert.equal(typeof compiled.postFilter, "function");

  const html = renderFollowingDocument(buildFollowingViewModel({
    ...parsed,
    matchCount: 5,
    previewItems: [{ id: "20261201001", title: "NYCHA Generator Maintenance", url: "/notices/20261201001" }],
  }), {
    externalBridge: {
      label: "Partner Tool",
      basePath: "/partner/",
      returnFromParam: "partner",
      returnLabel: "← Return to Partner Tool",
    },
  });
  assert.match(html, /following-create--sentence/);
  assert.match(html, /data-following-sentence-form="true"/);
  assert.match(html, /← Return to Partner Tool/);
  assert.match(html, /5 matching records/);
});

test("/browse/contracts/ honors ?facet= entity_refs_all and includes open-snapshot Housing Authority in agency options", () => {
  const facet = JSON.stringify({
    noticeType: "solicitation",
    entity_refs_all: ["agency:id:housing-authority"],
  });
  const state = parseContractsQuery(`facet=${encodeURIComponent(facet)}`);
  assert.equal(state.mode, "open");
  assert.equal(state.agency, "Housing Authority");

  const snapshot = JSON.parse(fs.readFileSync(new URL("../../site/data/money_default_open.json", import.meta.url), "utf8"));
  const { result, options } = buildOpenContractsResult(snapshot, state, {
    clock: new Date(snapshot.generated_at),
    agencies: ["Parks and Recreation"],
  });
  assert.ok(result.total_matches >= 1, "expected at least 1 real NYCHA open solicitation in committed snapshot");
  assert.ok(result.results.every((row) => row.agency === "Housing Authority"));
  assert.ok(options.agencies.includes("Housing Authority"), "open-snapshot agency must appear in select options");
});
