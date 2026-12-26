// The evening publisher delivers every input the hosted refresh withholds.
// Each case runs the real script against a throwaway remote: delivery when the
// pins name the rebuilt bytes, refusal when they do not, and the committed
// files put back when the acquisition does not complete.
import assert from "node:assert/strict";
import test from "node:test";

import { HELD_INPUT_RELEASES } from "../tools/lib/held_input_release.mjs";
import {
  ACQUIRED,
  ACQUISITIONS,
  BOARD_COMMITTEES,
  BOARD_PEOPLE,
  COMMITTED,
  DATED_BRANCH,
  HIRES,
  MEETINGS,
  OPEN,
  PASSPORT_GRAPH,
  REFUSAL,
  RULES,
  SNAPSHOT,
  acquisitions,
  publish,
  rebuiltTree,
  heldReleaseChecks,
  releaseChecks,
  releaseOrder,
  releaseProposals,
} from "./helpers/warehouse_publisher_harness.mjs";

const HELD_PATHS = HELD_INPUT_RELEASES.map((row) => row.path);
const CASES = [
  { id: "contracts-resident-snapshot", datasets: "contracts-open,contracts-resident-snapshot", delivered: [OPEN, SNAPSHOT] },
  { id: "meetings-domain", datasets: "meetings-domain", delivered: [MEETINGS, RULES] },
  { id: "staffing-hires", datasets: "staffing-hires", delivered: [HIRES] },
  { id: "community-board-people", datasets: "community-board-people", delivered: [BOARD_PEOPLE] },
  { id: "community-board-committees", datasets: "community-board-committees", delivered: [BOARD_COMMITTEES] },
];

test("the cases cover every acquisition the publisher makes for a held input", () => {
  assert.deepEqual(
    [...new Set([...CASES.flatMap((row) => row.delivered)])].sort(),
    [...HELD_PATHS].sort(),
  );
  for (const row of CASES) assert.ok(ACQUISITIONS.some((entry) => entry.datasets === row.datasets), row.datasets);
});

for (const { id, datasets, delivered } of CASES) {
  const others = HELD_PATHS.filter((path) => !delivered.includes(path));

  test(`${id} is delivered with its files once the release pins name the rebuilt bytes`, () => {
    publish({ due: [id], pinsCurrent: true }, ({ result, rows, branches, pushed }) => {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(acquisitions(rows, datasets).length, 1);
      assert.deepEqual(branches, [DATED_BRANCH, "refs/heads/main"]);
      for (const path of delivered) assert.equal(pushed(path), ACQUIRED, path);
      for (const path of others) assert.equal(pushed(path), COMMITTED, path);
      // The rebuild read the tree that was committed.
      const tree = rebuiltTree(rows);
      for (const path of delivered) assert.equal(tree[path], ACQUIRED, path);
      for (const path of others) assert.equal(tree[path], COMMITTED, path);
      // Releases are published after the rebuild and checked before the commit.
      // The held releases go first and are checked while the tree still holds
      // what the rebuild wrote. Only then are the entity intelligence inputs
      // restored from their pins and the constellation rebuilt from them, so
      // the retained pin step publishes a constellation whose inputs are pinned.
      const at = releaseOrder(rows);
      assert.ok(at.rebuilt >= 0 && at.proposed > at.rebuilt, "the held releases are published after the rebuild");
      assert.ok(at.heldChecked > at.proposed, "the held releases are checked straight after they are published");
      assert.ok(at.restoredLookup > at.heldChecked && at.restoredGraph > at.heldChecked, "the pinned entity intelligence is restored after that check");
      assert.ok(at.constellation > at.restoredLookup && at.constellation > at.restoredGraph, "the constellation is rebuilt from the restored inputs");
      assert.ok(at.retained > at.constellation, "the retained pin step follows the constellation rebuild");
      assert.ok(at.checked > at.retained, "the commit check follows every publication");
      assert.equal(releaseProposals(rows).length, 1);
      assert.equal(heldReleaseChecks(rows).length, 1);
      assert.equal(releaseChecks(rows).length, 1);
    });
  });

  test(`${id} is refused when a release pin does not name the rebuilt bytes`, () => {
    publish({ due: [id] }, ({ result, rows, branches }) => {
      assert.equal(result.status, 1, result.stderr);
      assert.ok(result.stderr.includes(REFUSAL), result.stderr);
      assert.equal(acquisitions(rows, datasets).length, 1);
      assert.equal(releaseChecks(rows).length, 1);
      assert.deepEqual(branches, ["refs/heads/main"]);
    });
  });

  test(`${id} goes back to the committed files when its acquisition does not complete`, () => {
    publish({ due: [id], failing: [datasets], pinsCurrent: true }, ({ result, rows, branches }) => {
      assert.notEqual(result.status, 0, result.stderr);
      assert.equal(acquisitions(rows, datasets).length, 1);
      // Nothing held is staged, so there is nothing for the commit check to refuse.
      assert.equal(releaseChecks(rows).length, 0);
      assert.deepEqual(branches, ["refs/heads/main"]);
      const tree = rebuiltTree(rows);
      for (const path of HELD_PATHS) assert.equal(tree[path], COMMITTED, path);
    });
  });
}

test("the rules snapshot written with the meetings one publishes district activity before the rebuild", () => {
  publish({ due: ["meetings-domain", "rules-domain"], pinsCurrent: true }, ({ result, rows, pushed }) => {
    assert.equal(result.status, 0, result.stderr);
    // The rules step finds the snapshot the meetings command wrote and reads nothing more.
    assert.equal(pushed(RULES), ACQUIRED);
    const activity = rows.findIndex(({ tool, args }) => tool === "refresh_retained_pin_generations" && args[args.indexOf("--only") + 1] === "district-activity");
    const rebuilt = rows.findIndex(({ tool, tree }) => tool === "rebuild" && tree);
    assert.ok(activity >= 0 && activity < rebuilt, "district activity is published with the rules snapshot, before the rebuild");
  });
});

test("a failed meetings acquisition leaves the rules snapshot to its own step", () => {
  publish({ due: ["meetings-domain", "rules-domain"], failing: ["meetings-domain"], pinsCurrent: true }, ({ result, rows, pushed }) => {
    assert.notEqual(result.status, 0, result.stderr);
    assert.equal(acquisitions(rows, "rules-domain").length, 1);
    assert.equal(pushed(RULES), ACQUIRED);
    assert.equal(pushed(MEETINGS), COMMITTED);
    assert.equal(rebuiltTree(rows)[MEETINGS], COMMITTED);
  });
});

test("one input that does not complete does not hold back the others", () => {
  publish({
    due: ["staffing-hires", "community-board-people", "community-board-committees"],
    failing: ["community-board-people"],
    pinsCurrent: true,
  }, ({ result, pushed }) => {
    assert.notEqual(result.status, 0, result.stderr);
    assert.equal(pushed(HIRES), ACQUIRED);
    assert.equal(pushed(BOARD_COMMITTEES), ACQUIRED);
    assert.equal(pushed(BOARD_PEOPLE), COMMITTED);
  });
});

test("a held release that is not published refuses the input built into it", () => {
  // The publication step reports the failure; the check after it is what
  // stops the refresh, before anything is restored over the rebuilt tree.
  publish({ due: ["staffing-hires"], releasesPublished: false, heldReleasesCurrent: false }, ({ result, rows, branches }) => {
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stderr.includes("kept its prior generation"), result.stderr);
    assert.ok(result.stderr.includes(REFUSAL), result.stderr);
    const at = releaseOrder(rows);
    assert.ok(at.heldChecked > at.proposed);
    assert.equal(at.restoredLookup, -1, "nothing is restored over a tree that is refused");
    assert.equal(at.retained, -1, "the retained pin step does not run for a refused refresh");
    assert.equal(releaseChecks(rows).length, 0);
    assert.deepEqual(branches, ["refs/heads/main"]);
  });
});

test("a release the retained pin step keeps back refuses the input built into it", () => {
  // The held releases were published; the constellation, or another release
  // of the retained pin step, was not. Only the commit check reads those.
  publish({ due: ["contracts-open"] }, ({ result, rows, branches }) => {
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stderr.includes(REFUSAL), result.stderr);
    const at = releaseOrder(rows);
    assert.ok(at.retained > at.heldChecked && at.checked > at.retained);
    assert.deepEqual(branches, ["refs/heads/main"]);
  });
});

test("a passport graph the rebuild rewrites is committed only with the releases built from it", () => {
  // Nothing held is due. The rebuild alone moves the tracked graph.
  const night = { due: ["agency-procurement-history"], rebuilt: [PASSPORT_GRAPH] };
  // The entity intelligence releases were not published at the rebuilt bytes.
  publish({ ...night, heldReleasesCurrent: false }, ({ result, rows, branches }) => {
    assert.notEqual(result.status, 0, result.stderr);
    assert.ok(result.stderr.includes(REFUSAL), result.stderr);
    assert.equal(releaseProposals(rows).length, 1);
    assert.equal(heldReleaseChecks(rows).length, 1);
    assert.equal(releaseOrder(rows).restoredLookup, -1);
    assert.deepEqual(branches, ["refs/heads/main"]);
  });
  // They were, and the constellation built from them was not.
  publish(night, ({ result, rows, branches }) => {
    assert.notEqual(result.status, 0, result.stderr);
    assert.ok(result.stderr.includes(REFUSAL), result.stderr);
    assert.equal(releaseChecks(rows).length, 1);
    assert.deepEqual(branches, ["refs/heads/main"]);
  });
  publish({ ...night, pinsCurrent: true }, ({ result, rows, pushed }) => {
    assert.equal(heldReleaseChecks(rows).length, 1, result.stderr);
    assert.equal(releaseChecks(rows).length, 1, result.stderr);
    assert.equal(pushed(PASSPORT_GRAPH), ACQUIRED, result.stderr);
  });
  // A rebuild that leaves the graph alone owes no check.
  publish({ due: ["agency-procurement-history"] }, ({ rows }) => {
    assert.equal(releaseProposals(rows).length, 1);
    assert.equal(heldReleaseChecks(rows).length, 0);
    assert.equal(releaseChecks(rows).length, 0);
  });
});

test("no held input is acquired, published or checked on a night none is due", () => {
  publish({ due: [] }, ({ result, rows, branches }) => {
    assert.equal(result.status, 0, result.stderr);
    for (const row of ACQUISITIONS) assert.equal(acquisitions(rows, row.datasets).length, 0, row.datasets);
    assert.equal(releaseProposals(rows).length, 0);
    assert.equal(heldReleaseChecks(rows).length, 0);
    assert.equal(releaseChecks(rows).length, 0);
    assert.deepEqual(branches, ["refs/heads/main"]);
  });
});
