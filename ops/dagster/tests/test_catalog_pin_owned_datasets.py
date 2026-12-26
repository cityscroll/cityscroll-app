"""The catalog pass publishes no release an evening pin step owns.

Each pin step publishes a release and advances its pin row in one pull
request. The catalog pass writes no pin and its tree holds the generation main
pins, so a release it also published would go back to the earlier generation
until that pull request merged, and then be active under an id no pin names.

The publisher's registry pass leaves those releases out itself, so the job
needs no list of them and its command asks for nothing.

Two checks, neither of which contacts a bucket:

* the catalog command is the asset's own, recorded in process;
* that command then runs the real publisher against a local object store and a
  registry holding every pin-owned dataset and one control dataset (skipped when
  no Node runtime is on PATH).
"""
from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from cityscroll_dagster import assets
from cityscroll_dagster.runner import StepResult

REPO = Path(__file__).resolve().parents[3]
REGISTRY = REPO / assets.R2_CATALOG
REPLAY_COMMANDS = REPO / "test/fixtures/pin-owner-publication/catalog-pass-commands.json"
CONTROL = "catalog-pass-control"
OBSERVED_AT = "2026-12-26T00:00:00.000Z"
INCLUDE_PIN_OWNED = "--include-pin-owned-datasets"
PIN_OWNERS = (
    'import { pinOwnedReleases } from "./tools/lib/held_input_release.mjs";'
    "process.stdout.write(JSON.stringify([...pinOwnedReleases()]));"
)


def _flag(command: list[str], name: str) -> str | None:
    return command[command.index(name) + 1] if name in command else None


def recorded_catalog_command(workspace: Path) -> list[str]:
    """The publisher command `r2_full_catalog_publish` starts on the production channel."""
    commands: list[list[str]] = []

    def record(command, *, cwd, env=None, timeout_s=0, check=True) -> StepResult:
        command = list(command)
        commands.append(command)
        if "tools/refresh_published_source_acquisitions.mjs" in command:
            receipt = workspace / command[command.index("tools/refresh_published_source_acquisitions.mjs") + 1]
            receipt.parent.mkdir(parents=True, exist_ok=True)
            receipt.write_text(json.dumps({"sources": []}), encoding="utf-8")
        return StepResult(command=command, returncode=0, duration_s=0.01, stdout_tail="", stderr_tail="")

    env = {"CITYSCROLL_R2_PUBLISH_BUCKET": "fixture-bucket", "CITYSCROLL_R2_PUBLISH_CHANNEL": "production"}
    context = SimpleNamespace(run=SimpleNamespace(tags={}), log=mock.Mock())
    with (
        mock.patch.object(assets, "build_refresh_env", return_value=env),
        mock.patch.object(assets, "resolve_staging_workspace", return_value=workspace),
        mock.patch.object(assets, "run_step", side_effect=record),
    ):
        assets.r2_full_catalog_publish.op.compute_fn.decorated_fn(context)
    return next(command for command in commands if "--registry" in command)


def against_local_store(command: list[str], *, node: str, registry: Path, root: Path, receipt: Path) -> list[str]:
    """The same command, aimed at a local object store and a fixture tree."""
    out = [node]
    rest = iter(command[1:])
    for arg in rest:
        if arg == "--registry":
            next(rest)
            out += ["--registry", str(registry)]
        elif arg == "--r2-api-bucket":
            next(rest)
            out += ["--store-dir", str(root / "store")]
        elif arg == "--token-file":
            next(rest)
        else:
            out.append(arg)
    return out + [
        "--root-dir", str(root / "tree"),
        "--lock-dir", str(root / "lock"),
        "--observed-at", OBSERVED_AT,
        "--receipt-out", str(receipt),
    ]


@unittest.skipUnless(shutil.which("node"), "needs a Node runtime")
class CatalogPassLeavesPinOwnedReleases(unittest.TestCase):
    def setUp(self) -> None:
        self.node = shutil.which("node")
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        listed = subprocess.run(
            [self.node, "--input-type=module", "-e", PIN_OWNERS],
            cwd=REPO, capture_output=True, text=True, check=True,
        )
        self.owners = dict(json.loads(listed.stdout))
        self.command = recorded_catalog_command(self.root / "workspace")

    def _publish(self, command: list[str], label: str) -> dict[str, dict]:
        """Run the publisher over every pin-owned dataset and one control."""
        root = self.root / label
        registry = root / "registry.json"
        entries = []
        for dataset_id in [*self.owners, CONTROL]:
            rel = f"site/data/pin-owner-fixture/{dataset_id}.json"
            path = root / "tree" / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps({"dataset_id": dataset_id}), encoding="utf-8")
            entries.append({"dataset_id": dataset_id, "tier": "wave4", "git_commit": False, "paths": [rel]})
        registry.write_text(json.dumps({"datasets": entries}), encoding="utf-8")
        receipt = root / "receipt.json"
        ran = subprocess.run(
            against_local_store(command, node=self.node, registry=registry, root=root, receipt=receipt),
            cwd=REPO, capture_output=True, text=True,
        )
        self.assertEqual(ran.returncode, 0, ran.stderr)
        return {row["dataset_id"]: row for row in json.loads(receipt.read_text(encoding="utf-8"))["datasets"]}

    def test_the_owned_set_is_the_three_installed_pin_steps(self) -> None:
        self.assertEqual(
            set(self.owners.values()),
            {
                "tools/refresh_retained_pin_generations.mjs",
                "tools/release_held_inputs.mjs",
                "tools/refresh_linked_land_generation.mjs",
            },
        )
        script = (REPO / "ops/dagster/warehouse-data-pr.sh").read_text(encoding="utf-8")
        for owner in set(self.owners.values()):
            self.assertRegex(script, rf"{owner.replace('.', chr(92) + '.')}[^\n]*--propose")

    def test_every_owned_release_is_one_the_catalog_pass_would_otherwise_publish(self) -> None:
        registry = json.loads(REGISTRY.read_text(encoding="utf-8"))
        entries = {entry["dataset_id"]: entry for entry in registry["datasets"]}
        grouped = {
            member["dataset_id"]
            for group in (registry.get("release_groups") or {}).values()
            for member in group.get("members") or []
        }
        hand_skipped = set(assets.CIVIC_UNBUILT_DATASET_IDS) | {assets.PARCEL_DATASET}
        for dataset_id in self.owners:
            with self.subTest(dataset_id=dataset_id):
                self.assertIn(dataset_id, entries)
                self.assertIsNot(entries[dataset_id].get("publish"), False)
                self.assertNotIn(dataset_id, grouped)
                self.assertNotIn(dataset_id, hand_skipped)
        # The job names a few of them itself. The rest are left out only by the
        # publisher's rule, so that rule is what this file holds in place.
        named = [dataset_id for dataset_id in self.owners if dataset_id in self.command]
        self.assertLess(len(named), len(self.owners))

    def test_the_catalog_command_skips_every_owned_release(self) -> None:
        self.assertNotIn(INCLUDE_PIN_OWNED, self.command)
        self.assertEqual(_flag(self.command, "--registry"), assets.R2_CATALOG)
        receipts = self._publish(self.command, "as-it-is")
        for dataset_id, owner in self.owners.items():
            with self.subTest(dataset_id=dataset_id):
                self.assertEqual(receipts[dataset_id].get("skipped"), "pin_owned")
                self.assertEqual(receipts[dataset_id].get("owner"), owner)
                self.assertNotIn("release_id", receipts[dataset_id])
        self.assertTrue(receipts[CONTROL]["changed"])
        channel = json.loads((self.root / "as-it-is/store/channels/production.json").read_text(encoding="utf-8"))
        self.assertEqual(set(channel["datasets"]), {CONTROL})

    def test_the_offline_replay_runs_this_jobs_command(self) -> None:
        # The committed replay receipt is only evidence for the arguments it ran.
        recorded = json.loads(REPLAY_COMMANDS.read_text(encoding="utf-8"))
        self.assertEqual(recorded["command"], self.command[self.command.index("--skip-group-members"):])
        self.assertEqual(recorded["as_it_was_adds"], [INCLUDE_PIN_OWNED])

    def test_the_registry_pass_as_it_was_published_them(self) -> None:
        # What the catalog pass did to these releases before the publisher's
        # registry pass left them out: all but the few the job names itself.
        receipts = self._publish([*self.command, INCLUDE_PIN_OWNED], "as-it-was")
        published = [dataset_id for dataset_id in self.owners if dataset_id not in self.command]
        self.assertGreater(len(published), 0)
        for dataset_id in published:
            with self.subTest(dataset_id=dataset_id):
                self.assertTrue(receipts[dataset_id]["changed"])
                self.assertRegex(receipts[dataset_id]["release_id"], r"^\d{8}T\d{6}Z-[a-f0-9]{12}$")


if __name__ == "__main__":
    unittest.main()
