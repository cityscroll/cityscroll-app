import test from "node:test";
import assert from "node:assert/strict";
import { previewWeeklyRecovery } from "../src/lib/digest_recovery_preview.mjs";

const edition = "2026-12-21";
const account = { eligible: true, reserved: 0, holds: [], lastSent: "2026-10-05T13:00:00Z",
  watches: [{ id: "A", active: true, freq: "weekly", lens: "money", lang: "en" }] };
const item = (n) => ({ item_kind: "rfp", lens: "money", watch: "A", requestId: "1234567890" + n,
  revision: false, title: "A & B <test>", agency: "Works", due: "2027-01-0" + n + "T10:30:00.000" });
const current = x => ({ request_id: x.requestId, agency_name: x.agency, short_title: x.title, due_date: x.due });
function draft(overrides = {}, items = [item(1)], notices = items.map(current)) {
  return previewWeeklyRecovery({ ...account, items, ...overrides }, notices, edition);
}

test("one short, deterministic edition with public links only", () => {
  const items = [4, 1, 3, 2, 1].map(item);
  const result = draft({}, items, [1, 2, 3, 4].map(n => current(item(n))));
  assert.deepEqual(result.ids, items.slice(1, 4).map(x => x.requestId).sort());
  assert.match(result.html, /A &amp; B &lt;test&gt;/);
  assert.match(result.text, /Jan 1, 2027.*10:30 AM ET/);
  assert.equal((result.html.match(/href=/g) || []).length, 3);
  assert.doesNotMatch(result.html, /token|<img|<test>/);
  assert.equal(result.omitted, 2);
  assert.deepEqual(items.map(x => x.requestId.slice(-1)), ["4","1","3","2","1"]);
});

test("hold, missing evidence, uncertain delivery and recent cadence cannot produce a draft", () => {
  for (const change of [{ holds: ["operator"] }, { holds: ["provider"] }, { eligible: false },
    { holds: undefined }, { reserved: undefined }, { reserved: 1 }, { lastSent: null },
    { lastSent: "2026-12-11T13:00:00Z" }, { watches: [] }]) assert.equal(draft(change).html, undefined);
  assert.throws(() => previewWeeklyRecovery(account, [], "2026-12-22"), /Monday/);
});

test("discard orphaned, revised, changed, missing, ambiguous and expired notices", () => {
  for (const change of [{ watch: "old" }, { revision: true }, { due: "2026-12-21T10:30:00.000" },
    { due: "2027-02-31T10:00:00" }, { requestId: "../" }, { item_kind: "award" }]) {
    assert.equal(draft({}, [{ ...item(1), ...change }]).html, undefined);
  }
  const open = current(item(1));
  for (const notices of [[], [open, open], [{ ...open, due_date: item(2).due }]]) {
    assert.equal(draft({}, [item(1)], notices).html, undefined);
  }
  for (const override of [{ active: false }, { freq: "daily" }, { lang: "es" }]) {
    assert.equal(draft({ watches: [{ ...account.watches[0], ...override }] }).html, undefined);
  }
});
