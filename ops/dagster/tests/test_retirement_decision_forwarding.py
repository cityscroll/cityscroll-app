"""The warehouse delivery tail is handed the configured retirement decision.

The asset settles only what the tail's retirement gate is asked to read; the
gate decides whether that decision is verified. Two kinds of check:

* the asset runs in process with the tail's launch recorded, so the forwarded
  environment and the reported metadata are the asset's own;
* the recorded environment is then given to the real gate command (skipped
  when no Node runtime is on PATH), so "configured" is shown to retire the tail
  only for a verified deployed decision.

Every decision here is a fixture written to a temporary directory. No schedule,
publisher, repository or bucket is contacted, and no decision file is shipped.
"""
from __future__ import annotations

import datetime as dt
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from dagster import Failure

from cityscroll_dagster import assets
from cityscroll_dagster.runner import StepResult

REPO = Path(__file__).resolve().parents[3]
TAIL = REPO / "ops/dagster/warehouse-data-pr.sh"
GATE = "tools/schedule_retirement.mjs"
OWNER_GATE = "tools/refresh_owner_epoch.mjs"
DECISION = assets.RETIREMENT_DECISION_ENV
RUN_AT = "2026-12-16T18:00:00+00:00"
AS_OF = "2026-12-16T18:00:00.000Z"
AUTHORIZED_UNTIL = "2099-12-17T18:00:00.000Z"
NOTHING_DUE = "No warehouse Git outputs are due.\n"
# Variables a runner or an operator shell may carry. Each case names its own.
AMBIENT = (DECISION, "CITYSCROLL_REFRESH_ENV_FILE", "GITHUB_EVENT_NAME", "GITHUB_OUTPUT", "GITHUB_STEP_SUMMARY")


def _materialize(environ: dict[str, str], *, stdout: str = NOTHING_DUE, returncode: int = 0):
    """Run the asset once and return its result and the tail's launch."""
    now = dt.datetime.fromisoformat(RUN_AT).timestamp()
    tags = {
        assets.WAREHOUSE_DATA_PR_DATE_TAG: "20261216",
        assets.OPTIONAL_REFRESH_CUTOFF_TAG: str(now + 600),
    }
    # No earlier stage ran in this run.
    context = SimpleNamespace(
        run=SimpleNamespace(tags=tags), log=mock.Mock(),
        instance=mock.Mock(get_latest_materialization_event=mock.Mock(return_value=None)),
    )
    launches: list[tuple[list[str], dict[str, str]]] = []

    def step(command, *, cwd, env=None, **_kwargs) -> StepResult:
        command = list(command)
        if OWNER_GATE not in command:
            launches.append((command, dict(env or {})))
        tail = command[:2] == ["bash", "ops/dagster/warehouse-data-pr.sh"]
        return StepResult(
            command=command, returncode=returncode if tail else 0, duration_s=0.01,
            stdout_tail=stdout if tail else "", stderr_tail="",
        )

    base = {key: value for key, value in os.environ.items() if key not in AMBIENT}
    with (
        mock.patch.dict(os.environ, {**base, **environ}, clear=True),
        mock.patch.object(assets.time, "time", return_value=now),
        mock.patch.object(assets, "resolve_staging_workspace", return_value=Path("/fixture/staging")),
        mock.patch.object(assets, "_browser_python_bin", return_value=Path("/fixture/browser-python/bin")),
        mock.patch.object(assets, "run_step", side_effect=step),
    ):
        result = assets.warehouse_data_pr.op.compute_fn.decorated_fn(context)
    assert len(launches) == 1, launches
    command, env = launches[0]
    assert command[:2] == ["bash", "ops/dagster/warehouse-data-pr.sh"], command
    assert env[assets.WAREHOUSE_DATA_PR_STAGE_ENV] == "deliver", env
    return result, env


class RetirementDecisionForwardingTest(unittest.TestCase):
    def test_an_unconfigured_decision_leaves_the_tail_on_its_default(self) -> None:
        for label, environ in [("unset", {}), ("empty", {DECISION: ""}), ("blank", {DECISION: " \t "})]:
            with self.subTest(label):
                result, env = _materialize(environ)
                self.assertNotIn(DECISION, env)
                self.assertEqual(result.metadata["status"], "completed")
                self.assertEqual(result.metadata["retirement_decision"], "unset")
                self.assertEqual(result.metadata["retirement"], "retained")

    def test_a_configured_decision_reaches_the_tail(self) -> None:
        relative = "state/retirement-decision.json"
        home = Path("/fixture/home")
        for configured, forwarded in [
            ("/fixture/state/retirement-decision.json", "/fixture/state/retirement-decision.json"),
            ("  /fixture/state/retirement-decision.json\n", "/fixture/state/retirement-decision.json"),
            (str(Path("~") / relative), str(home / relative)),
            # The gate resolves a relative path against the checkout it runs from.
            (relative, relative),
        ]:
            with self.subTest(configured=configured):
                result, env = _materialize({"HOME": str(home), DECISION: configured})
                self.assertEqual(env[DECISION], forwarded)
                self.assertEqual(result.metadata["retirement_decision"], "configured")
                # Configuring a decision does not by itself retire anything.
                self.assertEqual(result.metadata["retirement"], "retained")

    def test_the_host_environment_file_can_configure_the_decision(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            env_file = Path(tmp) / "refresh.env"
            env_file.write_text(f'{DECISION}="/fixture/state/from-file.json"\n', encoding="utf-8")
            _result, env = _materialize({"CITYSCROLL_REFRESH_ENV_FILE": str(env_file)})
            self.assertEqual(env[DECISION], "/fixture/state/from-file.json")
            # The process environment keeps precedence over the file, as for every other setting.
            _result, env = _materialize({
                "CITYSCROLL_REFRESH_ENV_FILE": str(env_file), DECISION: "/fixture/state/from-process.json",
            })
            self.assertEqual(env[DECISION], "/fixture/state/from-process.json")
            env_file.write_text(f"{DECISION}=\n", encoding="utf-8")
            _result, env = _materialize({"CITYSCROLL_REFRESH_ENV_FILE": str(env_file)})
            self.assertNotIn(DECISION, env)

    def test_the_asset_reports_a_retired_tail_only_from_the_tails_own_line(self) -> None:
        marker = assets.WAREHOUSE_DATA_PR_RETIRED_MARKER
        self.assertIn(f'echo "{marker}"', TAIL.read_text(encoding="utf-8"))
        configured = {DECISION: "/fixture/state/retirement-decision.json"}

        result, _env = _materialize(configured, stdout=f"{marker}\n")
        self.assertEqual(result.metadata["status"], "completed")
        self.assertEqual(result.metadata["retirement"], "deactivated")

        # A line that merely mentions the marker, or a failed tail, is not a retirement.
        result, _env = _materialize(configured, stdout=f"note: {marker} (not this run)\n")
        self.assertEqual(result.metadata["retirement"], "retained")
        with self.assertRaises(Failure) as failed:
            _materialize(configured, stdout=f"{marker}\n", returncode=1)
        metadata = failed.exception.metadata
        self.assertEqual(metadata["status"].value, "gap")
        self.assertEqual(metadata["retirement_decision"].value, "configured")
        self.assertNotIn("retirement", metadata)


def _node_json(node: str, source: str):
    done = subprocess.run(
        [node, "--input-type=module", "-e", source], cwd=REPO, capture_output=True, text=True, timeout=60, check=True,
    )
    return json.loads(done.stdout)


@unittest.skipUnless(shutil.which("node"), "needs a Node runtime on PATH")
class ForwardedDecisionGateTest(unittest.TestCase):
    """The environment the asset forwards, evaluated by the tail's real gate command."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.node = shutil.which("node")
        tail = TAIL.read_text(encoding="utf-8")
        # The tail runs the gate from the owning checkout with these arguments.
        cls.gate_args = ["--workflow-gate", "--surface", "warehouse"]
        assert f'"$owner_root/{GATE}" {" ".join(cls.gate_args)})' in tail
        assert 'CITYSCROLL_RETIREMENT_DECISION="$retirement_decision"' in tail
        pairs = _node_json(cls.node, (
            'import { readFileSync } from "node:fs";'
            'import { DEFAULT_MANIFEST_PATH } from "./tools/refresh_owner_epoch.mjs";'
            'import { applicablePairs } from "./tools/schedule_retirement.mjs";'
            "console.log(JSON.stringify(applicablePairs(JSON.parse(readFileSync(DEFAULT_MANIFEST_PATH, 'utf8')))));"
        ))
        assert len(pairs) > 1, pairs
        owners = _node_json(cls.node, (
            'import { readFileSync } from "node:fs";'
            'import { DEFAULT_MANIFEST_PATH } from "./tools/refresh_owner_epoch.mjs";'
            'import { transferredManifest } from "./tools/schedule_retirement.mjs";'
            "console.log(JSON.stringify(transferredManifest(JSON.parse(readFileSync(DEFAULT_MANIFEST_PATH, 'utf8')))));"
        ))
        cls.verified = {
            "owners": owners,
            "workspace": "deployed",
            "attempt": 1,
            "asOf": AS_OF,
            "decision": {
                "schema": "cityscroll.retirement_decision.v1",
                "ok": True, "ready": True, "resumed": True,
                "retires": False, "applied": False, "writes": False,
            },
            "executions": [
                {
                    "clock": pair["clock"], "group": pair["group"], "admission": "scheduled",
                    "status": "completed", "installed": True, "source": "installed",
                    "authorized_until": AUTHORIZED_UNTIL, "writer": "warehouse", "delivery": "healthy",
                }
                for pair in pairs
            ],
            "cohorts": [{
                "id": "resident-datasets", "proven": True,
                "hook": "ops/first-class-refresh/run-warehouse-refresh.sh",
                "dataPrPath": "data/warehouse-refresh-proven",
            }],
            "jobs": [{"id": "hosted-all-tier"}, {"id": "warehouse-data-pr"}, {"id": "legacy-hook"}],
            "production": {
                "workflow": "present", "installed": True, "fires": 1,
                "dataOnlyAppDeploy": False, "receiptsVerified": True, "revision": "fixture-revision",
            },
        }

    def _gate(self, environ: dict[str, str]) -> tuple[str, str]:
        _result, env = _materialize(environ)
        done = subprocess.run(
            [self.node, str(REPO / GATE), *self.gate_args],
            cwd=REPO, env=env, capture_output=True, text=True, timeout=60, check=False,
        )
        self.assertEqual(done.returncode, 0, done.stderr)
        return done.stdout.strip(), done.stderr

    def test_only_a_verified_deployed_decision_retires_the_tail(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)

            def put(name: str, value) -> str:
                path = root / name
                path.write_text(value if isinstance(value, str) else json.dumps(value), encoding="utf-8")
                return str(path)

            manual = {
                **self.verified,
                "executions": [{**row, "admission": "manual"} for row in self.verified["executions"]],
            }
            undeclared = {key: value for key, value in self.verified.items() if key != "workspace"}
            verified = put("verified.json", self.verified)
            retained = [
                ("unset", {}, ""),
                ("blank", {DECISION: "  "}, ""),
                ("missing file", {DECISION: str(root / "absent.json")}, "evaluation failed"),
                ("malformed file", {DECISION: put("malformed.json", "{not json")}, "evaluation failed"),
                ("not a decision object", {DECISION: put("list.json", "[]")}, "evaluation failed"),
                (
                    "pull-request workspace",
                    {DECISION: put("pull-request.json", {**self.verified, "workspace": "pull_request"})},
                    '"condition":"pr_workspace"',
                ),
                ("undeclared workspace", {DECISION: put("undeclared.json", undeclared)}, '"condition":"pr_workspace"'),
                ("unverified decision", {DECISION: put("manual.json", manual)}, '"condition":"manual_only"'),
                (
                    "verified decision on a pull-request runner",
                    {DECISION: verified, "GITHUB_EVENT_NAME": "pull_request"},
                    '"condition":"pr_workspace"',
                ),
            ]
            for label, environ, evidence in retained:
                with self.subTest(label):
                    answer, stderr = self._gate(environ)
                    self.assertEqual(answer, "deactivate=false")
                    self.assertIn(evidence, stderr)

            answer, stderr = self._gate({DECISION: verified})
            self.assertEqual(answer, "deactivate=true")
            self.assertIn("deactivation authorized", stderr)


if __name__ == "__main__":
    unittest.main()
