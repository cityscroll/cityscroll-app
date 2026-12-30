// The housing builder wrote August 5 as its read date whatever day it ran, so
// a new read could not be told from an old one.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const READ_AT = "2027-01-02T03:04:05.000Z";

function build({ status = 200 } = {}) {
  const root = mkdtempSync(join(tmpdir(), "mih-builder-"));
  try {
    for (const dir of ["tools", "site/data", "worker/src/data"]) mkdirSync(join(root, dir), { recursive: true });
    cpSync(new URL("../tools/build_mih_project_lookup.mjs", import.meta.url), join(root, "tools/build.mjs"));
    writeFileSync(join(root, "city.mjs"), `const RealDate = Date;
      globalThis.Date = class extends RealDate { constructor(...at) { super(...(at.length ? at : ["${READ_AT}"])); } };
      globalThis.fetch = async (url) => Response.json(${status} === 200
      ? [{ project_id: "2021K0001", project_nam: "Example rezoning", status: "Adopted", project_status: "Complete" }]
      : { error: true }, { status: ${status} });`);
    const run = spawnSync(process.execPath, ["--import", join(root, "city.mjs"), join(root, "tools/build.mjs")], { encoding: "utf8" });
    let document = null;
    try { document = JSON.parse(readFileSync(join(root, "site/data/mih_project_lookup.json"), "utf8")); } catch { /* nothing written */ }
    return { run, document };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("the housing file says when it was read", () => {
  const { document } = build();
  for (const at of [document.observed_at, document.materialized_at, document.rows[0].provenance.mih.retrieved_at]) {
    assert.equal(at, READ_AT);
  }
});

test("an error answer from the City is never written as an empty housing file", () => {
  const { run, document } = build({ status: 410 });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /the City answered 410/);
  assert.equal(document, null);
});
