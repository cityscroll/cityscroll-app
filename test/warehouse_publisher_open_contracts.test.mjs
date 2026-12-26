import assert from "node:assert/strict";
import test from "node:test";

import {
  ACQUIRED,
  COMMITTED,
  DATED_BRANCH,
  HOSTED,
  OPEN,
  REFUSAL,
  SNAPSHOT,
  acquisitions,
  publish,
  rebuiltTree,
  releaseChecks,
  releaseOrder,
} from "./helpers/warehouse_publisher_harness.mjs";

const PAIR = "contracts-open,contracts-resident-snapshot";

test("open contracts are acquired by the evening publisher and refused when a release pin does not name the rebuilt bytes", () => {
  publish({ due: ["contracts-open"] }, ({ result, rows, branches }) => {
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stderr.includes(REFUSAL), result.stderr);
    assert.equal(acquisitions(rows, PAIR).length, 1);
    const at = releaseOrder(rows);
    assert.ok(at.retained >= 0, "the retained pin step did not run");
    assert.ok(at.checked > at.retained, "the held input check did not follow the retained pin step");
    // Derived lookups are published only from pinned inputs: the entity
    // intelligence inputs are restored from their pins and the constellation
    // rebuilt from them before the retained pin step uploads it.
    assert.ok(at.restoredLookup >= 0, "entity-intelligence was not restored from its pin");
    assert.ok(at.restoredGraph >= 0, "passport graph was not restored from its pin");
    assert.ok(at.constellation >= 0, "constellation was not rebuilt from pinned inputs");
    assert.ok(at.restoredLookup < at.constellation && at.restoredGraph < at.constellation,
      "pinned inputs must be restored before the constellation rebuild");
    assert.ok(at.constellation < at.retained, "constellation rebuild must precede the retained pin step");
    assert.deepEqual(branches, ["refs/heads/main"]);
  });
});

test("open contracts and the resident snapshot are delivered once their release pins name the rebuilt bytes", () => {
  publish({ due: ["contracts-open"], pinsCurrent: true }, ({ result, rows, branches, pushed }) => {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(releaseChecks(rows).length, 1);
    assert.deepEqual(branches, [DATED_BRANCH, "refs/heads/main"]);
    assert.equal(pushed(OPEN), ACQUIRED);
    assert.equal(pushed(SNAPSHOT), ACQUIRED);
    // The rebuild saw the tree that was committed: the acquired pair, and the
    // hosted rail's three files as they were.
    for (const path of HOSTED) assert.equal(pushed(path), COMMITTED, path);
    const tree = rebuiltTree(rows);
    assert.equal(tree[OPEN], ACQUIRED);
    assert.equal(tree[HOSTED[0]], COMMITTED);
  });
});

test("a failed open contracts acquisition puts both files back and publishes nothing from them", () => {
  publish({ due: ["contracts-open"], failing: [PAIR] }, ({ result, rows, branches }) => {
    assert.notEqual(result.status, 0, result.stderr);
    assert.equal(acquisitions(rows, PAIR).length, 1);
    assert.equal(releaseChecks(rows).length, 0);
    assert.deepEqual(branches, ["refs/heads/main"]);
    const tree = rebuiltTree(rows);
    assert.equal(tree[OPEN], COMMITTED);
    assert.equal(tree[SNAPSHOT], COMMITTED);
  });
});

test("open contracts are left alone on a night they are not due", () => {
  publish({ due: [] }, ({ result, rows, branches }) => {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(acquisitions(rows, PAIR).length, 0);
    assert.equal(releaseChecks(rows).length, 0);
    assert.deepEqual(branches, ["refs/heads/main"]);
  });
});

test("open contracts hydration runs before staffing-exams refresh so lookup_tail cannot clobber fresh exam sources", () => {
  publish({ due: ["contracts-open", "staffing-exams"], pinsCurrent: true }, ({ result, rows }) => {
    assert.equal(result.status, 0, result.stderr);
    const openIdx = rows.indexOf(acquisitions(rows, PAIR)[0]);
    const staffingIdx = rows.indexOf(acquisitions(rows, "staffing-exams")[0]);
    assert.ok(openIdx >= 0, "contracts-open refresh did not run");
    assert.ok(staffingIdx >= 0, "staffing-exams refresh did not run");
    assert.ok(openIdx < staffingIdx, `contracts-open (idx ${openIdx}) must run before staffing-exams (idx ${staffingIdx})`);
  });
});
