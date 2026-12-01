/**
 * Process-owned exclusive lock for the one writer of a data-plane channel.
 *
 * The lock is keyed by the object store (bucket or local directory) and the
 * channel name, and it lives in a state directory that is never inside the
 * checkout that runs the publisher: refresh runs use disposable checkouts, and
 * a lock held there would vanish with the checkout while the pointer write it
 * guards was still in flight.
 *
 * Ownership is a live process, not a clock. The lock file names its owner's
 * pid and process start time; a file whose owner has exited (or whose pid was
 * reused by another process) is stale and is taken over by renaming it aside,
 * so only one contender can win the takeover. A blocked writer fails before it
 * reads or writes any pointer.
 *
 * This is mutual exclusion among writers on one host. It is not a
 * compare-and-swap on the object store, which the R2 REST adapter does not
 * offer; see docs/runbooks/r2-data-plane-cutover.md for the multi-host options.
 */
import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

export const WRITER_LOCK_SCHEMA = "cityscroll.data_plane_writer_lock.v1";

export class WriterBlockedError extends Error {
  constructor(message, holder) {
    super(message);
    this.name = "WriterBlockedError";
    this.code = "WRITER_BLOCKED";
    this.holder = holder;
  }
}

export function defaultWriterLockDir(env = process.env) {
  if (env.CITYSCROLL_R2_WRITER_LOCK_DIR) return path.resolve(env.CITYSCROLL_R2_WRITER_LOCK_DIR);
  const state = env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  return path.join(state, "cityscroll", "r2-writer-locks");
}

export function writerLockKey({ storeIdentity, channel }) {
  if (!storeIdentity) throw new Error("writer lock requires a store identity");
  if (!channel) throw new Error("writer lock requires a channel");
  return createHash("sha256").update(`${storeIdentity}\0${channel}`).digest("hex").slice(0, 32);
}

function realOrResolved(target) {
  let probe = path.resolve(target);
  const tail = [];
  while (!existsSync(probe)) {
    tail.unshift(path.basename(probe));
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  return path.join(realpathSync(probe), ...tail);
}

/** Refuse a lock directory inside the checkout that is running the publisher. */
export function assertLockDirOutsideCheckout(lockDir, repoRoot) {
  if (!repoRoot) return;
  const dir = realOrResolved(lockDir);
  const root = realOrResolved(repoRoot);
  if (dir === root || dir.startsWith(root + path.sep)) {
    throw new Error(`writer lock directory must be outside the checkout (${root}); set CITYSCROLL_R2_WRITER_LOCK_DIR`);
  }
}

function processStartToken(pid) {
  const res = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" });
  if (res.status !== 0) return null;
  const text = String(res.stdout || "").trim();
  return text || null;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function holderIsLive(holder) {
  if (!holder || !Number.isInteger(holder.pid) || holder.pid <= 0) return false;
  if (!pidAlive(holder.pid)) return false;
  if (holder.process_started) {
    const current = processStartToken(holder.pid);
    if (current && current !== holder.process_started) return false;
  }
  return true;
}

function readHolder(lockPath) {
  try {
    return JSON.parse(readFileSync(lockPath, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Take the exclusive writer lock or throw WriterBlockedError. Never touches the
 * object store. `waitMs` (default 0) polls for a busy lock before giving up.
 */
export async function acquireWriterLock({
  storeIdentity,
  channel,
  lockDir = defaultWriterLockDir(),
  repoRoot = null,
  purpose = "publish",
  waitMs = 0,
  pollMs = 250,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  assertLockDirOutsideCheckout(lockDir, repoRoot);
  mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  const key = writerLockKey({ storeIdentity, channel });
  const lockPath = path.join(lockDir, `${key}.lock`);
  const token = randomBytes(12).toString("hex");
  const body = {
    schema: WRITER_LOCK_SCHEMA,
    key,
    store: storeIdentity,
    channel,
    purpose,
    token,
    pid: process.pid,
    process_started: processStartToken(process.pid),
    host: os.hostname(),
    acquired_at: new Date().toISOString(),
  };
  const deadline = Date.now() + Math.max(0, waitMs);

  for (;;) {
    let fd = null;
    try {
      fd = openSync(lockPath, "wx", 0o600);
      writeSync(fd, `${JSON.stringify(body)}\n`);
      closeSync(fd);
      fd = null;
      break;
    } catch (error) {
      if (fd !== null) closeSync(fd);
      if (error?.code !== "EEXIST") throw error;
    }
    const holder = readHolder(lockPath);
    if (holder && holderIsLive(holder)) {
      if (Date.now() < deadline) {
        await sleepImpl(pollMs);
        continue;
      }
      throw new WriterBlockedError(
        `another writer holds ${channel} (pid ${holder.pid}, ${holder.purpose || "publish"}, since ${holder.acquired_at}); no pointer was read or written`,
        { pid: holder.pid, purpose: holder.purpose || null, acquired_at: holder.acquired_at || null },
      );
    }
    // Stale (owner exited, pid reused, or an unreadable half-written file):
    // rename it aside. Exactly one contender's rename succeeds.
    const aside = `${lockPath}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
    try {
      renameSync(lockPath, aside);
      rmSync(aside, { force: true });
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }

  let released = false;
  const onExit = () => release();
  function release() {
    if (released) return;
    released = true;
    process.removeListener("exit", onExit);
    // Only remove the file if it is still ours.
    const current = readHolder(lockPath);
    if (current?.token === token) rmSync(lockPath, { force: true });
  }
  process.once("exit", onExit);

  return {
    key,
    path: lockPath,
    token,
    pid: process.pid,
    acquired_at: body.acquired_at,
    release,
    /** Throws if the lock file no longer names this holder. */
    assertHeld() {
      if (released || readHolder(lockPath)?.token !== token) {
        throw new Error(`writer lock for ${channel} is no longer held; refusing to continue`);
      }
    },
  };
}

export async function withWriterLock(options, fn) {
  const lock = await acquireWriterLock(options);
  try {
    return await fn(lock);
  } finally {
    lock.release();
  }
}
