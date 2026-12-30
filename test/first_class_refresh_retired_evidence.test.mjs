import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

import { INCIDENT, RECEIPT, RECEIPT_SCHEMA, readIncident, replaySide } from "./helpers/refresh_retired_evidence_replay.mjs";

const ROOT = new URL("../", import.meta.url).pathname;

// The scheduled refresh of 2026-12-30 added eleven evidence documents back two
// days after they were retired: nine rebuild commands still wrote them under
// docs/, and the refresh stages everything under that declared path. The
// public-content gate refuses those files, so every refresh was blocked.
test("a refresh rebuild followed by staging the declared paths stages no retired evidence document", () => {
  const incident = readIncident(ROOT);
  assert.equal(incident.documents.length, 11);
  for (const row of incident.documents) {
    assert.ok(!existsSync(new URL(row.path, new URL("../", import.meta.url))), `${row.path} was retired and must stay out of the repository`);
  }

  const side = replaySide(ROOT, { incident });
  assert.deepEqual(side.still_written, [], "a rebuild step still writes a retired evidence document");
  assert.deepEqual(side.staged_retired_documents, [], "the refresh staged a retired evidence document");
  assert.deepEqual(
    side.staged_additions.filter((file) => file.startsWith("docs/")),
    [],
    "the replayed rebuild commands left a new file under docs/ for the refresh to stage",
  );
  assert.ok(side.declared_published_paths.includes("docs"), "the replay stages the paths the refresh declares");
});

test("the replay receipt records both sides of the frozen incident", () => {
  const incident = readIncident(ROOT);
  const receipt = JSON.parse(readFileSync(new URL(`../${RECEIPT}`, import.meta.url), "utf8"));
  assert.equal(receipt.schema, RECEIPT_SCHEMA);
  assert.equal(receipt.inputs.incident.path, INCIDENT);
  assert.equal(receipt.inputs.incident.sha256, incident.sha256, "the receipt was produced from another incident record");
  assert.equal(receipt.compared.documents, incident.documents.length);
  assert.equal(receipt.before.still_written.length, incident.documents.length, "every recorded document was still written before the change");
  assert.ok(receipt.before.staged_retired_documents.length > 0, "the replay reproduced the staging before the change");
  assert.deepEqual(receipt.after.still_written, []);
  assert.deepEqual(receipt.after.staged_retired_documents, []);
  assert.equal(receipt.verdict, "pass");
  assert.ok(receipt.does_not_establish.length > 0);
});
