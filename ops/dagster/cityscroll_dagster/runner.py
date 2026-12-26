"""Bounded subprocess, environment, and ephemeral worktree helpers for CityScroll Dagster assets."""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import signal
import subprocess
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Mapping, Sequence

PACKAGE_DIR = Path(__file__).resolve().parent
PACKAGE_RELATIVE_PATH = Path("ops/dagster/cityscroll_dagster")


DEFAULT_NODE_HEAP_MB = 1536
DEFAULT_STEP_TIMEOUT_S = 1800


@dataclass(frozen=True)
class StepResult:
    command: list[str]
    returncode: int
    duration_s: float
    stdout_tail: str
    stderr_tail: str


def _output_tail(stdout: str, stderr: str) -> str:
    return f"stderr tail:\n{stderr}\nstdout tail:\n{stdout}"


class StepCommandError(RuntimeError):
    """A command exited nonzero. The result carries its output for the caller."""

    def __init__(self, result: StepResult) -> None:
        super().__init__(
            f"Command failed (exit {result.returncode}, {result.duration_s}s): {' '.join(result.command)}\n"
            f"{_output_tail(result.stdout_tail, result.stderr_tail)}"
        )
        self.result = result


class StepTimeout(subprocess.TimeoutExpired):
    """A command outlived its limit. Says what it had printed when it was stopped."""

    def __init__(self, command: Sequence[str], timeout: float, stdout: str, stderr: str) -> None:
        super().__init__(list(command), timeout, output=stdout, stderr=stderr)
        self.stdout_tail = (stdout or "")[-4000:]
        self.stderr_tail = (stderr or "")[-4000:]

    def __str__(self) -> str:
        return (
            f"Command stopped at its {round(self.timeout)} second limit: {' '.join(self.cmd)}\n"
            f"{_output_tail(self.stdout_tail, self.stderr_tail)}"
        )


def _text(value: str | bytes | None) -> str:
    return value.decode("utf-8", "replace") if isinstance(value, bytes) else value or ""


def load_env_file(path: Path) -> dict[str, str]:
    """Parse a simple KEY=VALUE shell env file without executing arbitrary code."""
    loaded: dict[str, str] = {}
    if not path.is_file():
        return loaded
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[len("export "):].strip()
        if "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1]
        if key:
            loaded[key] = val
    return loaded


def build_refresh_env(extra: Mapping[str, str] | None = None) -> dict[str, str]:
    """Assemble execution environment with bounded V8 heap and optional host env file."""
    env = dict(os.environ)
    env_file = env.get("CITYSCROLL_REFRESH_ENV_FILE")
    if env_file:
        for k, v in load_env_file(Path(env_file).expanduser()).items():
            env.setdefault(k, v)
    node_opts = env.get("NODE_OPTIONS", "")
    if "--max-old-space-size" not in node_opts:
        heap = env.get("CITYSCROLL_REFRESH_MAX_OLD_SPACE_MB", str(DEFAULT_NODE_HEAP_MB))
        env["NODE_OPTIONS"] = f"{node_opts} --max-old-space-size={heap}".strip()
    # Scheduled warehouse acquisition must work on a clean host. Local
    # rehearsals can explicitly supply offline mode in the refresh environment.
    env.setdefault("CITYSCROLL_PIN_MODE", "live")
    env.setdefault("CITYSCROLL_VERIFY_TEST_CONCURRENCY", "2")
    if env.get("CITYSCROLL_R2_PUBLISH_BUCKET"):
        env.setdefault("CITYSCROLL_R2_PRODUCTION_WRITER", "dagster-warehouse-refresh")
    if extra:
        env.update(extra)
    return env


def resolve_staging_workspace() -> Path:
    """Return the persistent Dagster staging worktree path on fast storage."""
    configured = os.environ.get("CITYSCROLL_DAGSTER_WORKSPACE")
    if configured:
        return Path(configured).expanduser().resolve()
    tmp_root = Path(os.environ.get("TMPDIR", tempfile.gettempdir()))
    return (tmp_root / "cityscroll-dagster-workspace").resolve()


def resolve_base_repo() -> Path:
    """Return the read-only source repository used to sync the staging worktree."""
    configured = os.environ.get("CITYSCROLL_REPO")
    if configured:
        return Path(configured).expanduser().resolve()
    return Path(__file__).resolve().parents[3]


def sync_staging_worktree(
    base_repo: Path,
    workspace: Path,
    *,
    default_branch: str = "main",
    env: Mapping[str, str] | None = None,
) -> str:
    """Ensure `workspace` is a clean git worktree synced to `origin/<default_branch>`."""
    run_env = dict(env) if env is not None else build_refresh_env()
    subprocess.run(
        ["git", "-C", str(base_repo), "fetch", "--quiet", "origin", default_branch],
        check=True,
        env=run_env,
        timeout=300,
    )
    if (workspace / ".git").exists():
        subprocess.run(
            ["git", "-C", str(workspace), "reset", "--hard", f"origin/{default_branch}"],
            check=True,
            env=run_env,
            timeout=120,
        )
        subprocess.run(
            ["git", "-C", str(workspace), "clean", "-fdq"],
            check=True,
            env=run_env,
            timeout=120,
        )
    else:
        if workspace.exists():
            shutil.rmtree(workspace)
        workspace.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(
            [
                "git",
                "-C",
                str(base_repo),
                "worktree",
                "add",
                "--force",
                "--detach",
                str(workspace),
                f"origin/{default_branch}",
            ],
            check=True,
            env=run_env,
            timeout=300,
        )
    sha = subprocess.check_output(
        ["git", "-C", str(workspace), "rev-parse", "HEAD"],
        text=True,
        env=run_env,
        timeout=30,
    ).strip()
    return sha


def package_digests(package_dir: Path) -> dict[str, str]:
    """Map each Python source in a package tree to the SHA-256 of its bytes."""
    return {
        str(path.relative_to(package_dir)): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in sorted(package_dir.rglob("*.py"))
        if "__pycache__" not in path.parts
    }


def _read_ref(git_dir: Path, ref: str) -> str:
    """Return the commit a branch names, from its own file or the packed list."""
    common = git_dir / "commondir"
    shared_dir = git_dir / common.read_text(encoding="utf-8").strip() if common.is_file() else git_dir
    loose = shared_dir / ref
    if loose.is_file():
        return loose.read_text(encoding="utf-8").strip()
    packed = (shared_dir / "packed-refs").read_text(encoding="utf-8").splitlines()
    return next((line.split(" ", 1)[0] for line in packed if line.endswith(f" {ref}")), "")


def checkout_head(checkout: Path) -> str:
    """Return the checked-out commit without starting Git, or "" when there is none to read."""
    try:
        git_dir = checkout / ".git"
        if git_dir.is_file():
            # A linked worktree holds a pointer to its Git directory.
            git_dir = checkout / git_dir.read_text(encoding="utf-8").removeprefix("gitdir:").strip()
        head = (git_dir / "HEAD").read_text(encoding="utf-8").strip()
        return _read_ref(git_dir, head.removeprefix("ref:").strip()) if head.startswith("ref:") else head
    except (OSError, ValueError):
        return ""


def current_code_revision() -> str:
    """Name the code a run started now would use: the installed package and the checkout.

    A run records it so a later look can tell whether anything changed since. An
    unreadable part is left empty, because this must never stop a schedule tick.
    """
    try:
        sources = json.dumps(package_digests(PACKAGE_DIR), sort_keys=True)
        package = hashlib.sha256(sources.encode("utf-8")).hexdigest()
    except OSError:
        package = ""
    return f"{package[:12]}-{checkout_head(resolve_staging_workspace())[:12]}"


def code_drift(workspace: Path, loaded_dir: Path | None = None) -> list[str]:
    """List how the loaded orchestration code differs from the synced checkout.

    The code location runs an installed copy of `ops/dagster`, so a merge to the
    default branch changes nothing in a long-lived daemon until the copy is
    re-synced and the code location reloaded. Empty means the loaded code is the
    code the checkout in `workspace` carries.
    """
    reference_dir = workspace / PACKAGE_RELATIVE_PATH
    if not reference_dir.is_dir():
        return [f"the checkout has no {PACKAGE_RELATIVE_PATH}"]
    loaded = package_digests(loaded_dir or PACKAGE_DIR)
    reference = package_digests(reference_dir)
    drift = []
    for name in sorted(loaded.keys() | reference.keys()):
        if name not in loaded:
            drift.append(f"{name}: in the checkout, missing from the loaded code")
        elif name not in reference:
            drift.append(f"{name}: in the loaded code, missing from the checkout")
        elif loaded[name] != reference[name]:
            drift.append(f"{name}: differs from the checkout")
    return drift


def assert_loaded_code_current(workspace: Path, loaded_dir: Path | None = None) -> None:
    """Refuse to run a refresh with orchestration code older than the checkout.

    Steps added to the default branch (for example a promotion gate) would
    otherwise be skipped silently while the run still reports success.
    """
    drift = code_drift(workspace, loaded_dir)
    if drift:
        raise RuntimeError(
            "The loaded Dagster code does not match the synced checkout's "
            f"{PACKAGE_RELATIVE_PATH}:\n  " + "\n  ".join(drift)
            + "\nRe-sync the installed copy from the checkout and reload the code location "
            "(restart the daemon and webserver), then run again."
        )


def run_step(
    command: Sequence[str],
    *,
    cwd: Path,
    env: Mapping[str, str] | None = None,
    timeout_s: float = DEFAULT_STEP_TIMEOUT_S,
    check: bool = True,
    kill_process_group: bool = False,
) -> StepResult:
    """Execute one bounded command, returning structured timing and log tails."""
    run_env = dict(env) if env is not None else build_refresh_env()
    started = time.monotonic()
    if kill_process_group:
        with subprocess.Popen(
            list(command), cwd=cwd, env=run_env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, start_new_session=True,
        ) as child:
            try:
                stdout, stderr = child.communicate(timeout=timeout_s)
            except BaseException as error:
                # Include subprocesses spawned by the Node entry point, such as PDF converters.
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                if not isinstance(error, subprocess.TimeoutExpired):
                    raise
                # The pipes close with the group, so this returns what was printed.
                try:
                    stdout, stderr = child.communicate(timeout=10)
                except subprocess.TimeoutExpired as late:  # a detached child still holds a pipe
                    stdout, stderr = _text(late.stdout), _text(late.stderr)
                raise StepTimeout(command, timeout_s, stdout, stderr) from error
            proc = subprocess.CompletedProcess(command, child.returncode, stdout, stderr)
    else:
        try:
            proc = subprocess.run(
                list(command), cwd=cwd, env=run_env, capture_output=True, text=True, timeout=timeout_s,
            )
        except subprocess.TimeoutExpired as error:
            raise StepTimeout(command, timeout_s, _text(error.stdout), _text(error.stderr)) from error
    duration = round(time.monotonic() - started, 2)
    result = StepResult(
        command=list(command),
        returncode=proc.returncode,
        duration_s=duration,
        stdout_tail=(proc.stdout or "")[-4000:],
        stderr_tail=(proc.stderr or "")[-4000:],
    )
    if check and proc.returncode != 0:
        raise StepCommandError(result)
    return result


def read_json_if_exists(path: Path) -> dict | None:
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


if __name__ == "__main__":
    import sys

    target = Path(sys.argv[1]) if len(sys.argv) > 1 else resolve_staging_workspace()
    try:
        assert_loaded_code_current(target)
    except RuntimeError as error:
        print(error, file=sys.stderr)
        raise SystemExit(1)
    print("The loaded Dagster code matches the checkout.")
