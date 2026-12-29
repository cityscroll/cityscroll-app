import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { computeModuleGraphDigest, readApplicationRuntimePin, validateModuleGraph } from "../tools/site_module_architecture.mjs";
import { bootChain } from "../tools/notice_cold_path.mjs";

const index = readFileSync(new URL("../site/index.html", import.meta.url), "utf8");
const nearYou = readFileSync(new URL("../site/near-you/index.html", import.meta.url), "utf8");
const pin = readApplicationRuntimePin();

test("index.html delegates application behavior to the compiled runtime", () => {
  assert.match(index, new RegExp(`<script type="module" src="${pin.entrypoints.main.bundle_url}"></script>`));
  assert.doesNotMatch(index, /app\/main\.mjs/);
  assert.doesNotMatch(index, /<script>\s*const SODA/);
  assert.deepEqual(bootChain("other"), pin.boot_chains.other);
  assert.equal(bootChain("notice").some((url) => url.includes("chunk-money-list-")), false);
  assert.equal(bootChain("other").some((url) => url.includes("chunk-money-list-")), true);
});

test("route documents load their own compiled entrypoints", () => {
  assert.match(nearYou, new RegExp(`src="${pin.entrypoints.map.bundle_url}"`));
  assert.match(nearYou, new RegExp(`src="${pin.entrypoints["walk-entry"].bundle_url}"`));
  assert.doesNotMatch(index, /application-runtime\/chunks\/map-/);
  assert.equal(Object.keys(pin.entrypoints).length, 12);
  assert.equal(pin.chunk_count, 35);
});

test("Notice keeps property and rules while the five lens groups stay gated", () => {
  const notice = bootChain("notice").join("\n");
  const other = bootChain("other").join("\n");
  assert.match(notice, /chunk-property-/);
  assert.match(notice, /chunk-rules-/);
  for (const lens of ["chunk-money-list-", "chunk-land-", "chunk-exams-", "chunk-staffing-", "chunk-meetings-"]) {
    assert.equal(notice.includes(lens), false, `${lens} is on the Notice chain`);
    assert.equal(other.includes(lens), true, `${lens} is missing from a lens route`);
  }
});

test("the command-line check accepts the pinned runtime this suite accepts", () => {
  assert.doesNotThrow(() => validateModuleGraph());
});

test("module-graph digest is the pinned compiled bundle", () => {
  const computed = computeModuleGraphDigest();
  assert.equal(computed.normalized_source_sha256, pin.bundle_sha256);
  assert.equal(computed.module_count, pin.chunk_count);
  assert.equal(
    computed.normalized_source_bytes,
    pin.files.filter((file) => file.path.endsWith(".mjs")).reduce((sum, file) => sum + file.bytes, 0),
  );
});
