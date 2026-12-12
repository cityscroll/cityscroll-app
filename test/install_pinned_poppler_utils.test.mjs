// The shared site build installs pdftotext before any browser shard runs.
// A 403 from packages.microsoft.com used to fail that apt-get update and
// take every browser, accessibility, and performance job down with it.
//
//   node --test test/install_pinned_poppler_utils.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "../tools/install_pinned_poppler_utils.sh");

test("poppler install disables a 403 packages.microsoft.com source before apt-get update", () => {
  const result = spawnSync("bash", [script, "--self-test"], { encoding: "utf8" });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /install_pinned_poppler_utils self-test ok/);
  assert.match(result.stderr, /microsoft-prod\.list/);
  assert.match(result.stderr, /azure-cli\.sources/);
  assert.match(result.stderr, /packages\.microsoft\.com apt source/);
});
