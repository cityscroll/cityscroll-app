/** Atomic JSON cache files. A file that does not parse is deleted and read as null. */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Write through a sibling temporary file, so a killed run never leaves a partial cache file. */
export function writeCacheFile(file, text) {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, text);
  renameSync(temporary, file);
}

/** Parse one JSON cache file; one that does not parse is deleted and read as null. */
export function readCacheFile(file, { onDiscard = () => {} } = {}) {
  const text = readFileSync(file, "utf8");
  try {
    return JSON.parse(text);
  } catch {
    rmSync(file, { force: true });
    onDiscard();
    return null;
  }
}
