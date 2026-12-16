// Hosted refresh commands are serial writers in a disposable checkout. Keep one
// independent copy of the last successful bytes, including hydrated, ignored
// inputs. A git checkout would discard successful work and miss those inputs.
import {
  constants, copyFileSync, lstatSync, mkdirSync, readdirSync, unlinkSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { withTempDirSync } from "./with_temp_dir.mjs";

function inventory(root, paths) {
  const files = new Map();
  function visit(name) {
    if (name === "worker/node_modules") return;
    const file = join(root, name);
    const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!info) return;
    if (info.isDirectory()) {
      for (const child of readdirSync(file)) visit(join(name, child));
    } else if (info.isFile() && info.nlink === 1n) {
      files.set(name, `${info.ino}/${info.size}/${info.ctimeNs}/${info.mtimeNs}/${info.mode}`);
    } else {
      throw new Error(`unsupported refresh publication entry: ${name}`);
    }
  }
  for (const name of paths) {
    const parts = name.split("/");
    if (parts.some(part => !part || part === ".." || part === "." || part === ".git")) {
      throw new Error(`unsafe refresh publication path: ${name}`);
    }
    let parent = root;
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part);
      if (lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error(`unsupported refresh publication parent: ${name}`);
      }
    }
    visit(name);
  }
  return files;
}

function copy(from, to, name) {
  // determinism-lint: allow write hosted run mode creates backup or restore parents only
  mkdirSync(dirname(join(to, name)), { recursive: true });
  copyFileSync(join(from, name), join(to, name), constants.COPYFILE_FICLONE);
}

// Only enabled in the single-writer hosted job. Snapshot errors must escape the
// command loop: no receipt can certify a partially restored checkout.
export function withPublicationCheckpoint(root, paths, run) {
  if (!paths?.length) throw new Error("missing hosted publication paths");
  return withTempDirSync("refresh-checkpoint", backup => {
    if (resolve(backup).startsWith(resolve(root) + "/")) throw new Error("checkpoint must be outside the checkout");
    let saved = new Map();
    function save(next) {
      // determinism-lint: allow write hosted run mode drops superseded scratch copies
      for (const name of saved.keys()) if (!next.has(name)) unlinkSync(join(backup, name));
      for (const [name, stamp] of next) {
        if (saved.get(name) !== stamp) copy(root, backup, name);
      }
      saved = next;
    }
    save(inventory(root, paths));
    return run(result => {
      const current = inventory(root, paths);
      if (!result?.error && result?.status === 0) {
        save(current);
        return result;
      }
      let restored = 0;
      for (const name of current.keys()) {
        if (!saved.has(name)) {
          // determinism-lint: allow write hosted run mode removes files newly created by the failed command
          unlinkSync(join(root, name));
          restored++;
        }
      }
      for (const [name, stamp] of saved) {
        if (current.get(name) !== stamp) {
          copy(backup, root, name);
          restored++;
        }
      }
      console.error(`Restored ${restored} publication files after an unsuccessful refresh command`);
      return result;
    });
  });
}
