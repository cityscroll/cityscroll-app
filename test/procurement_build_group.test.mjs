/**
 * The production Pages build pins the procurement group that is active when
 * the build starts. These checks stub the activation pointer. They do not
 * contact the network or download a group.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  PROCUREMENT_GROUP_HEAD_PATH,
  PROCUREMENT_GROUP_HEAD_SCHEMA,
  PROCUREMENT_GROUP_ORIGIN,
} from "../site/procurement_release_reader.mjs";
import {
  activeGroupIdFromHead,
  resolveActiveProcurementGroup,
} from "../tools/lib/procurement_build_group.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GROUP_ID = "20260101T000000Z-abcdef012345";
const USER_AGENT = "CityScrollPagesBuild/1.0 (+https://cityscroll.org)";

function headDocument(overrides = {}) {
  return {
    schema: PROCUREMENT_GROUP_HEAD_SCHEMA,
    group_id: GROUP_ID,
    ...overrides,
  };
}

function jsonResponse(body, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    async json() {
      if (typeof body === "string") return JSON.parse(body);
      return body;
    },
  };
}

test("a valid activation pointer names the concrete group and sets the build user agent", async () => {
  const seen = [];
  const result = await resolveActiveProcurementGroup({
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return jsonResponse(headDocument());
    },
  });
  assert.deepEqual(result, { groupId: GROUP_ID, selection: "activation_pointer" });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, new URL(PROCUREMENT_GROUP_HEAD_PATH, PROCUREMENT_GROUP_ORIGIN).toString());
  assert.equal(seen[0].init.headers["User-Agent"], USER_AGENT);
  assert.equal(seen[0].init.headers.Accept, "application/json");
  assert.equal(seen[0].init.cf, undefined, "the activation pointer is not an immutable cached read");
});

test("a pointer that does not name a promoted group fails closed", () => {
  assert.throws(
    () => activeGroupIdFromHead(headDocument({ group_id: "head" })),
    /did not name a promoted group/,
  );
  assert.throws(
    () => activeGroupIdFromHead(headDocument({ schema: "other" })),
    /did not name a promoted group/,
  );
  assert.throws(
    () => activeGroupIdFromHead(null),
    /did not name a promoted group/,
  );
});

test("an unreachable, non-ok, or unreadable pointer fails closed", async () => {
  await assert.rejects(
    resolveActiveProcurementGroup({
      fetchImpl: async () => {
        throw new Error("network down");
      },
    }),
    /unreachable: network down/,
  );
  await assert.rejects(
    resolveActiveProcurementGroup({
      fetchImpl: async () => jsonResponse({}, { ok: false, status: 503 }),
    }),
    /answered 503/,
  );
  await assert.rejects(
    resolveActiveProcurementGroup({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          throw new Error("nope");
        },
      }),
    }),
    /not valid JSON/,
  );
  await assert.rejects(
    resolveActiveProcurementGroup({
      fetchImpl: async () => jsonResponse(headDocument({ group_id: "not-a-group" })),
    }),
    /did not name a promoted group/,
  );
  await assert.rejects(
    resolveActiveProcurementGroup({}),
    /a fetch implementation is required/,
  );
});

test("the Pages build resolves head only when no local store is configured", () => {
  const source = readFileSync(path.join(REPO, "tools/build_cloudflare_pages.mjs"), "utf8");
  assert.equal([...source.matchAll(/resolveActiveProcurementGroup\(/g)].length, 1);
  assert.match(source, /if \(procurementGroup === "head" && !storeDir\) \{/);
  const resolveAt = source.indexOf("resolveActiveProcurementGroup(");
  const hydrateAt = source.indexOf('runNode(sourceDir, "hydrate_procurement_release.mjs"');
  assert.ok(resolveAt > 0 && hydrateAt > resolveAt, "the pointer is resolved before hydration");
  assert.match(source, /process\.exit\(3\)/);
  assert.match(
    source,
    /check_procurement_index_coherence\.mjs",\s*procurementGroup\s*\?\s*\["--skip-source-fingerprint"\]\s*:\s*\[\]/,
    "pinned R2 procurement builds skip git-source fingerprint mismatch while keeping full artifact/index coherence checks",
  );
});
