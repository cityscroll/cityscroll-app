// Only immutable, public, digest-pinned inputs belong here. Never persist
// channel pointers, headers, credentials, or unverified response bodies.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function pinMode(env = process.env) {
  // Release and acquisition workflows still prove the live data plane.
  return env.CITYSCROLL_PIN_MODE || (env.GITHUB_ACTIONS === "true"
    && !["pull_request", "merge_group"].includes(env.GITHUB_EVENT_NAME) ? "live" : "offline");
}

export function pinDirectory() {
  return process.env.CITYSCROLL_PIN_CACHE || join(homedir(), ".cache", "cityscroll-pins", "v1");
}

function matches(bytes, file) {
  return bytes.length === file.bytes && createHash("sha256").update(bytes).digest("hex") === file.sha256;
}

export async function pinnedObject(file, load, { mode = pinMode(), cacheDir = pinDirectory() } = {}) {
  if (!/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.bytes) || file.bytes < 0) {
    throw new Error("Invalid pinned input digest or length");
  }
  if (mode === "live") return load();
  if (!["offline", "seed"].includes(mode)) throw new Error("Unknown CITYSCROLL_PIN_MODE");
  const dest = join(cacheDir, file.sha256);
  try {
    const bytes = readFileSync(dest);
    if (matches(bytes, file)) return { path: file.path, bytes, sha256: file.sha256, source: "cache" };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (mode !== "seed") throw new Error(`Missing or corrupt offline pin ${file.sha256}. Run make seed-pins once with network access.`);
  const result = await load();
  if (!matches(result.bytes, file)) throw new Error("Refusing to cache mismatched release bytes");
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  const temp = join(cacheDir, randomUUID());
  try {
    writeFileSync(temp, result.bytes, { flag: "wx", mode: 0o600 });
    renameSync(temp, dest);
  } finally {
    rmSync(temp, { force: true });
  }
  return result;
}
