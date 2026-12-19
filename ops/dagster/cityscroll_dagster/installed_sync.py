"""Keep the installed Dagster orchestration copy in step with the synced checkout.

The warehouse machine runs Dagster against an installed copy of `ops/dagster`,
not against the disposable checkout the refresh run syncs. A short-interval job
calls this module outside any refresh run, so a merged orchestration change is
copied into the installed location and both Dagster processes reload it before
the next run would have to refuse stale code.

The copy is transactional: the previous installed tree is backed up with a
timestamp, every load is verified through the Dagster GraphQL endpoint, and any
failure restores the backup and reloads the previous copy. No stock Dagster
import is needed here, so the check and its fixtures also run from a plain
Python interpreter.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shlex
import shutil
import signal
import subprocess
import sys
import time
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

from cityscroll_dagster.runner import (
    PACKAGE_RELATIVE_PATH,
    build_refresh_env,
    code_drift,
    resolve_base_repo,
    resolve_staging_workspace,
    sync_staging_worktree,
)

OPS_RELATIVE_PATH = PACKAGE_RELATIVE_PATH.parent
DEFAULT_KEEP_BACKUPS = 3
DEFAULT_DAGSTER_URL = "http://127.0.0.1:3170"
DEFAULT_DAGSTER_HOME = "/var/lib/cityscroll-dagster/home"
ACTIVE_RUN_STATUSES = (
    "QUEUED",
    "NOT_STARTED",
    "STARTING",
    "STARTED",
    "MANAGED",
    "SUSPENDED",
    "CANCELING",
)
DEPENDENCY_METADATA_FILES = (
    "pyproject.toml",
    "setup.py",
    "setup.cfg",
    "requirements.txt",
    "requirements-dev.txt",
    "uv.lock",
)
SYNC_IGNORE = shutil.ignore_patterns(
    "__pycache__",
    "*.pyc",
    "*.pyo",
    "*.egg-info",
    ".pytest_cache",
    ".mypy_cache",
)


@dataclass(frozen=True)
class SyncResult:
    """Outcome of one idempotent installed-code sync invocation."""

    status: str
    drift_before: tuple[str, ...] = ()
    drift_after: tuple[str, ...] = ()
    backup: Path | None = None
    reinstalled: bool = False
    reloaded: bool = False
    kept_backups: tuple[Path, ...] = ()
    active_runs: tuple[str, ...] = ()


def resolve_installed_dir(env: Mapping[str, str] | None = None) -> Path:
    """Return the installed `ops/dagster` root used by the Dagster venv."""
    environment = os.environ if env is None else env
    configured = environment.get("CITYSCROLL_DAGSTER_INSTALL_DIR", "").strip()
    if configured:
        return Path(configured).expanduser().resolve()
    home = environment.get("DAGSTER_HOME", "").strip() or DEFAULT_DAGSTER_HOME
    return Path(home).expanduser().resolve().parent / "ops" / "dagster"


def _installed_root(installed_dir: Path) -> Path:
    """Accept either the `ops/dagster` root or its package directory."""
    path = Path(installed_dir)
    if path.name == "cityscroll_dagster" and (path / "__init__.py").is_file():
        return path.parent
    return path


def _package_dir(installed_root: Path) -> Path:
    return installed_root / "cityscroll_dagster"


def dependency_metadata_digest(ops_dir: Path) -> dict[str, str]:
    """Hash the files that change what reinstalling the package would install."""
    digests: dict[str, str] = {}
    if not ops_dir.is_dir():
        return digests
    names = set(DEPENDENCY_METADATA_FILES)
    names.update(path.name for path in ops_dir.glob("requirements*.txt"))
    for name in sorted(names):
        path = ops_dir / name
        if path.is_file():
            digests[name] = hashlib.sha256(path.read_bytes()).hexdigest()
    return digests


def _unique_backup_dir(backup_root: Path, stamp: str) -> Path:
    candidate = backup_root / stamp
    suffix = 1
    while candidate.exists():
        suffix += 1
        candidate = backup_root / f"{stamp}-{suffix}"
    return candidate


def _create_backup(installed_root: Path, backup_root: Path, stamp: str) -> Path:
    backup_root.mkdir(parents=True, exist_ok=True)
    destination = _unique_backup_dir(backup_root, stamp)
    staging = backup_root / f".{destination.name}.tmp-{os.getpid()}"
    if staging.exists():
        shutil.rmtree(staging)
    try:
        shutil.copytree(installed_root, staging, symlinks=True)
        os.replace(staging, destination)
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise
    return destination


def _replace_tree(source: Path, destination: Path, ignore: Callable[[str, list[str]], set[str]] | None) -> None:
    """Replace `destination` with a filtered copy of `source` via a staging tree."""
    destination.parent.mkdir(parents=True, exist_ok=True)
    stamp = f"{os.getpid()}-{time.time_ns()}"
    staging = destination.parent / f".{destination.name}.staging-{stamp}"
    old = destination.parent / f".{destination.name}.old-{stamp}"
    if staging.exists():
        shutil.rmtree(staging)
    try:
        shutil.copytree(source, staging, symlinks=True, ignore=ignore)
        if destination.exists() or destination.is_symlink():
            os.replace(destination, old)
        os.replace(staging, destination)
    except BaseException:
        if not destination.exists() and old.exists():
            os.replace(old, destination)
        shutil.rmtree(staging, ignore_errors=True)
        raise
    else:
        if old.exists():
            shutil.rmtree(old, ignore_errors=True)


def _list_backups(backup_root: Path) -> list[Path]:
    if not backup_root.is_dir():
        return []
    directories = [
        path for path in backup_root.iterdir()
        if path.is_dir() and not path.name.startswith(".")
    ]
    return sorted(directories, key=lambda path: path.name)


def _prune_backups(backup_root: Path, keep: int) -> list[Path]:
    backups = _list_backups(backup_root)
    keep_count = max(0, keep)
    retained = backups[-keep_count:] if keep_count else []
    for path in backups:
        if path not in retained:
            shutil.rmtree(path, ignore_errors=True)
    return retained


def _graphql_endpoint(url: str) -> str:
    base = (url or DEFAULT_DAGSTER_URL).rstrip("/")
    return base if base.endswith("/graphql") else f"{base}/graphql"


def _post_graphql(
    url: str,
    query: str,
    *,
    timeout_s: float = 10.0,
    variables: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    payload = json.dumps({"query": query, "variables": dict(variables or {})}).encode("utf-8")
    request = urllib.request.Request(
        _graphql_endpoint(url),
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=timeout_s) as response:
        body = response.read().decode("utf-8")
    try:
        parsed = json.loads(body)
    except ValueError as error:
        raise RuntimeError("Dagster GraphQL response was not JSON") from error
    errors = parsed.get("errors")
    if errors:
        messages = "; ".join(str(item.get("message", item)) for item in errors)
        raise RuntimeError(f"Dagster GraphQL error: {messages}")
    data = parsed.get("data")
    if not isinstance(data, dict):
        raise RuntimeError("Dagster GraphQL response has no data")
    return data


def _active_runs_query() -> str:
    statuses = ", ".join(ACTIVE_RUN_STATUSES)
    return (
        "query ActiveRuns { runsOrError(filter: {statuses: [" + statuses + "]}) { "
        "__typename ... on Runs { results { runId status jobName } } "
        "... on PythonError { message } } }"
    )


def active_refresh_runs(
    dagster_url: str | None = None,
    *,
    request: Callable[[str], dict[str, Any]] | None = None,
) -> list[dict[str, str]]:
    """Return refresh runs that are queued or in flight."""
    url = dagster_url or DEFAULT_DAGSTER_URL
    query = _active_runs_query()
    data = request(query) if request is not None else _post_graphql(url, query)
    result = data.get("runsOrError") or {}
    typename = result.get("__typename")
    if typename == "Runs":
        return [
            {
                "runId": str(run.get("runId") or ""),
                "status": str(run.get("status") or ""),
                "jobName": str(run.get("jobName") or ""),
            }
            for run in (result.get("results") or [])
        ]
    message = result.get("message") or f"unexpected {typename or 'empty'} response"
    raise RuntimeError(f"Could not list Dagster runs: {message}")


def workspace_code_locations(
    dagster_url: str | None = None,
    *,
    request: Callable[[str], dict[str, Any]] | None = None,
) -> list[dict[str, str]]:
    """Return each loaded code location and its load status."""
    url = dagster_url or DEFAULT_DAGSTER_URL
    query = (
        "query WorkspaceLocations { workspaceOrError { __typename "
        "... on Workspace { locationEntries { name loadStatus } } "
        "... on PythonError { message } } }"
    )
    data = request(query) if request is not None else _post_graphql(url, query)
    workspace = data.get("workspaceOrError") or {}
    if workspace.get("__typename") != "Workspace":
        message = workspace.get("message") or f"unexpected {workspace.get('__typename') or 'empty'} response"
        raise RuntimeError(f"Could not load Dagster workspace: {message}")
    return [
        {"name": str(entry.get("name") or ""), "loadStatus": str(entry.get("loadStatus") or "")}
        for entry in (workspace.get("locationEntries") or [])
    ]


def code_locations_loaded(locations: Sequence[Mapping[str, str]]) -> tuple[bool, str]:
    if not locations:
        return False, "no code locations reported"
    bad = [
        f"{entry.get('name') or 'unnamed'}: {entry.get('loadStatus') or 'missing'}"
        for entry in locations
        if entry.get("loadStatus") != "LOADED"
    ]
    if bad:
        return False, "code locations not LOADED: " + ", ".join(bad)
    return True, ""


def verify_code_locations_loaded(
    dagster_url: str | None = None,
    *,
    timeout_s: float = 60.0,
    interval_s: float = 1.0,
    request: Callable[[str], dict[str, Any]] | None = None,
    clock: Callable[[], float] = time.monotonic,
    sleep: Callable[[float], None] = time.sleep,
) -> list[dict[str, str]]:
    """Wait until the webserver reports every configured code location LOADED."""
    deadline = clock() + timeout_s
    last_problem = "no code locations reported"
    while True:
        try:
            locations = workspace_code_locations(dagster_url, request=request)
            loaded, problem = code_locations_loaded(locations)
            if loaded:
                return locations
            last_problem = problem
        except Exception as error:  # The restarted webserver may not be listening yet.
            last_problem = str(error)
        if clock() >= deadline:
            raise RuntimeError(
                "Dagster code locations did not load after reload: " + last_problem
            )
        sleep(interval_s)


def reinstall_installed_package(
    installed_root: Path,
    *,
    env: Mapping[str, str] | None = None,
    run: Callable[..., Any] | None = None,
    python: str | None = None,
) -> None:
    """Reinstall the editable package after its dependency metadata changed."""
    environment = dict(os.environ if env is None else env)
    runner = run or subprocess.run
    configured = environment.get("CITYSCROLL_DAGSTER_REINSTALL_COMMAND", "").strip()
    if configured:
        command = [
            token.replace("{installed_dir}", str(installed_root))
            for token in shlex.split(configured)
        ]
        if "{installed_dir}" not in configured:
            command.append(str(installed_root))
    else:
        executable = python or sys.executable
        uv = Path(executable).resolve().parent / "uv"
        if not uv.is_file():
            found = shutil.which("uv")
            uv = Path(found) if found else uv
        if uv.is_file():
            command = [str(uv), "pip", "install", "--python", executable, "--editable", str(installed_root)]
        else:
            command = [executable, "-m", "pip", "install", "--editable", str(installed_root)]
    timeout_s = float(environment.get("CITYSCROLL_DAGSTER_REINSTALL_TIMEOUT_S", "600"))
    try:
        completed = runner(
            command,
            capture_output=True,
            text=True,
            timeout=timeout_s,
            env=environment,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise RuntimeError(f"Could not reinstall the Dagster package: {error}") from error
    if completed.returncode != 0:
        raise RuntimeError(
            f"Reinstalling the Dagster package failed (exit {completed.returncode}): "
            f"{' '.join(command)}\n{(completed.stderr or '')[-1000:]}"
        )


def _process_table() -> list[tuple[int, str]]:
    output = subprocess.check_output(
        ["ps", "-axww", "-o", "pid=,args="],
        text=True,
        timeout=30,
    )
    processes: list[tuple[int, str]] = []
    for line in output.splitlines():
        parts = line.strip().split(None, 1)
        if len(parts) != 2 or not parts[0].isdigit() or not parts[1]:
            continue
        processes.append((int(parts[0]), parts[1]))
    return processes


def _role_matches(arguments: str, role: str) -> bool:
    return role in arguments and "cityscroll_dagster.definitions" in arguments


def _stop_pids(pids: Sequence[int], *, wait_s: float = 15.0) -> None:
    for pid in pids:
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
    deadline = time.monotonic() + wait_s
    remaining = set(pids)
    while remaining and time.monotonic() < deadline:
        for pid in list(remaining):
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                remaining.discard(pid)
        if remaining:
            time.sleep(0.2)
    for pid in remaining:
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


def _launch_dagster_process(
    role: str,
    command: Sequence[str],
    *,
    environment: Mapping[str, str],
) -> None:
    kwargs: dict[str, Any] = {
        "stdin": subprocess.DEVNULL,
        "start_new_session": True,
        "env": dict(environment),
    }
    log_handle: Any = subprocess.DEVNULL
    try:
        home = Path(environment.get("DAGSTER_HOME") or DEFAULT_DAGSTER_HOME).expanduser()
        log_dir = home / "logs"
        log_dir.mkdir(parents=True, exist_ok=True)
        log_handle = open(log_dir / f"{role}.log", "ab")
    except OSError:
        log_handle = subprocess.DEVNULL
    try:
        subprocess.Popen(
            list(command),
            stdout=log_handle,
            stderr=subprocess.STDOUT,
            **kwargs,
        )
    finally:
        if hasattr(log_handle, "close"):
            log_handle.close()


def _default_dagster_command(role: str, environment: Mapping[str, str]) -> list[str]:
    executable = Path(sys.executable).resolve().parent / role
    if not executable.is_file():
        found = shutil.which(role)
        if not found:
            raise RuntimeError(
                f"Cannot restart {role}: no running process and no executable on PATH"
            )
        executable = Path(found)
    if role == "dagster-daemon":
        return [str(executable), "run", "-m", "cityscroll_dagster.definitions"]
    host = environment.get("CITYSCROLL_DAGSTER_WEBSERVER_HOST", "0.0.0.0")
    port = environment.get("CITYSCROLL_DAGSTER_WEBSERVER_PORT", "3170")
    return [str(executable), "-m", "cityscroll_dagster.definitions", "-h", host, "-p", port]


def reload_code_location(
    installed_root: Path,
    *,
    env: Mapping[str, str] | None = None,
    run: Callable[..., Any] | None = None,
    process_table: Callable[[], list[tuple[int, str]]] | None = None,
    stop_pids: Callable[[Sequence[int]], None] | None = None,
    launch: Callable[..., None] | None = None,
) -> None:
    """Restart the Dagster daemon and webserver so they import the installed copy."""
    environment = dict(os.environ if env is None else env)
    configured = environment.get("CITYSCROLL_DAGSTER_RELOAD_COMMAND", "").strip()
    if configured:
        command = [
            token.replace("{installed_dir}", str(installed_root))
            for token in shlex.split(configured)
        ]
        timeout_s = float(environment.get("CITYSCROLL_DAGSTER_RELOAD_TIMEOUT_S", "120"))
        runner = run or subprocess.run
        try:
            completed = runner(
                command,
                capture_output=True,
                text=True,
                timeout=timeout_s,
                env=environment,
            )
        except (OSError, subprocess.TimeoutExpired) as error:
            raise RuntimeError(f"Could not reload the Dagster code location: {error}") from error
        if completed.returncode != 0:
            raise RuntimeError(
                f"Reloading the Dagster code location failed (exit {completed.returncode}): "
                f"{' '.join(command)}\n{(completed.stderr or '')[-1000:]}"
            )
        return

    table = (process_table or _process_table)()
    stop = stop_pids or _stop_pids
    spawn = launch or _launch_dagster_process
    current_pid = os.getpid()
    for role in ("dagster-daemon", "dagster-webserver"):
        matches = [
            (pid, arguments)
            for pid, arguments in table
            if pid != current_pid and _role_matches(arguments, role)
        ]
        stop([pid for pid, _ in matches])
        command = shlex.split(matches[0][1]) if matches else _default_dagster_command(role, environment)
        spawn(role, command, environment=environment)


def _validate_timestamp(now: datetime | None) -> str:
    current = now or datetime.now(timezone.utc)
    if current.tzinfo is None:
        current = current.replace(tzinfo=timezone.utc)
    return current.astimezone(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def _summarize_runs(runs: Sequence[Any]) -> tuple[str, ...]:
    summaries: list[str] = []
    for run in runs:
        if isinstance(run, Mapping):
            label = run.get("jobName") or run.get("runId") or "run"
            status = run.get("status")
            summaries.append(f"{label} ({status})" if status else str(label))
        else:
            summaries.append(str(run))
    return tuple(summaries)


def sync_installed_code(
    workspace: Path,
    installed_dir: Path | None = None,
    *,
    dagster_url: str | None = None,
    active_runs: Callable[[], Sequence[Any]] | None = None,
    reload: Callable[[], None] | None = None,
    verify: Callable[[], Any] | None = None,
    reinstall: Callable[[Path], None] | None = None,
    backup_dir: Path | None = None,
    keep_backups: int = DEFAULT_KEEP_BACKUPS,
    now: datetime | None = None,
    env: Mapping[str, str] | None = None,
    sync_checkout: bool = False,
    base_repo: Path | None = None,
    sync_fn: Callable[..., str] | None = None,
) -> SyncResult:
    """Sync the installed `ops/dagster` copy when it differs and no run is active."""
    environment = dict(os.environ if env is None else env)
    workspace = Path(workspace)
    installed_root = _installed_root(Path(installed_dir) if installed_dir is not None else resolve_installed_dir(environment))
    url = (
        dagster_url
        or environment.get("CITYSCROLL_DAGSTER_GRAPHQL_URL")
        or environment.get("CITYSCROLL_DAGSTER_URL")
        or DEFAULT_DAGSTER_URL
    )
    probe = active_runs or (lambda: active_refresh_runs(url))
    reload_fn = reload or (lambda: reload_code_location(installed_root, env=environment))
    verify_fn = verify or (lambda: verify_code_locations_loaded(url))
    reinstall_fn = reinstall or (lambda root: reinstall_installed_package(root, env=environment))
    backups_root = backup_dir or Path(
        environment.get("CITYSCROLL_DAGSTER_BACKUP_DIR")
        or installed_root.parent / f"{installed_root.name}-backups"
    )

    if sync_checkout:
        active = _summarize_runs(probe())
        if active:
            return SyncResult(
                status="busy",
                active_runs=active,
                kept_backups=tuple(_list_backups(backups_root)),
            )
        sync = sync_fn or sync_staging_worktree
        refresh_env = build_refresh_env() if env is None else environment
        sync(base_repo or resolve_base_repo(), workspace, env=refresh_env)

    source_ops = workspace / OPS_RELATIVE_PATH
    existed = installed_root.is_dir()
    metadata_before = dependency_metadata_digest(installed_root) if existed else {}
    metadata_after = dependency_metadata_digest(source_ops) if source_ops.is_dir() else {}
    needs_reinstall = metadata_before != metadata_after
    drift_before = tuple(code_drift(workspace, _package_dir(installed_root)))
    if not drift_before and not needs_reinstall:
        return SyncResult(
            status="current",
            kept_backups=tuple(_list_backups(backups_root)),
        )

    active = _summarize_runs(probe())
    if active:
        return SyncResult(
            status="busy",
            drift_before=drift_before,
            drift_after=drift_before,
            active_runs=active,
            kept_backups=tuple(_list_backups(backups_root)),
        )

    if not source_ops.is_dir():
        raise RuntimeError(f"The synced checkout has no {OPS_RELATIVE_PATH}: {workspace}")

    backup_path: Path | None = None
    if existed:
        backup_path = _create_backup(installed_root, backups_root, _validate_timestamp(now))

    reloaded = False
    try:
        _replace_tree(source_ops, installed_root, SYNC_IGNORE)
        if needs_reinstall:
            reinstall_fn(installed_root)
        reload_fn()
        reloaded = True
        verify_fn()
        drift_after = tuple(code_drift(workspace, _package_dir(installed_root)))
        if drift_after:
            raise RuntimeError(
                "The installed copy still differs from the checkout after sync:\n  "
                + "\n  ".join(drift_after)
            )
    except BaseException as error:
        rollback_problems: list[str] = []
        try:
            if backup_path is not None:
                _replace_tree(backup_path, installed_root, None)
            elif installed_root.exists():
                shutil.rmtree(installed_root)
        except BaseException as restore_error:
            rollback_problems.append(f"restore failed: {restore_error}")
        rollback_reloaded = False
        try:
            reload_fn()
            rollback_reloaded = True
        except BaseException as reload_error:
            rollback_problems.append(f"previous copy reload failed: {reload_error}")
        kept = _prune_backups(backups_root, keep_backups)
        message = (
            f"Installed Dagster code sync failed: {error}. "
            f"Restored the previous installed copy at {installed_root} "
            f"and reloaded it."
        )
        if rollback_problems:
            message += " Rollback also reported: " + "; ".join(rollback_problems)
        if not rollback_reloaded and not rollback_problems:
            message += " The previous copy was not reloaded."
        failure = RuntimeError(message)
        failure.kept_backups = tuple(kept)  # type: ignore[attr-defined]
        raise failure from error

    kept = _prune_backups(backups_root, keep_backups)
    return SyncResult(
        status="updated",
        drift_before=drift_before,
        drift_after=(),
        backup=backup_path,
        reinstalled=needs_reinstall,
        reloaded=reloaded,
        kept_backups=tuple(kept),
    )


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Sync the installed Dagster orchestration copy when it is stale and no run is active.",
    )
    parser.add_argument("--workspace", default=None, help="Synced checkout worktree to compare against")
    parser.add_argument("workspace_path", nargs="?", default=None, help="Synced checkout worktree (positional alias)")
    parser.add_argument("--installed-dir", default=None, help="Installed ops/dagster directory")
    parser.add_argument("--dagster-url", default=None, help="Dagster webserver base URL")
    parser.add_argument("--backup-dir", default=None, help="Directory for timestamped backups")
    parser.add_argument("--keep-backups", type=int, default=DEFAULT_KEEP_BACKUPS)
    parser.add_argument(
        "--sync-checkout",
        action="store_true",
        help="Fast-forward the worktree to origin's default branch before comparing",
    )
    parser.add_argument("--json", action="store_true", dest="as_json")
    args = parser.parse_args(argv)

    workspace_arg = args.workspace or args.workspace_path
    workspace = Path(workspace_arg).expanduser() if workspace_arg else resolve_staging_workspace()
    installed_dir = Path(args.installed_dir).expanduser() if args.installed_dir else None
    backup_dir = Path(args.backup_dir).expanduser() if args.backup_dir else None
    try:
        result = sync_installed_code(
            workspace,
            installed_dir,
            dagster_url=args.dagster_url,
            backup_dir=backup_dir,
            keep_backups=args.keep_backups,
            sync_checkout=args.sync_checkout,
        )
    except Exception as error:
        print(f"ERROR: {error}", file=sys.stderr)
        return 1

    if args.as_json:
        payload = {
            "status": result.status,
            "drift_before": list(result.drift_before),
            "drift_after": list(result.drift_after),
            "backup": str(result.backup) if result.backup else None,
            "reinstalled": result.reinstalled,
            "reloaded": result.reloaded,
            "kept_backups": [str(path) for path in result.kept_backups],
            "active_runs": list(result.active_runs),
        }
        print(json.dumps(payload, sort_keys=True))
    elif result.status == "current":
        print("Installed Dagster code already matches the checkout.")
    elif result.status == "busy":
        runs = ", ".join(result.active_runs) or "active or queued runs"
        print(f"Deferred installed Dagster code sync; refresh runs active: {runs}")
    else:
        print(
            "Synced installed Dagster code"
            + (f" (backup {result.backup})" if result.backup else "")
            + ("; reinstalled package" if result.reinstalled else "")
            + "; reloaded and verified all code locations as LOADED."
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
