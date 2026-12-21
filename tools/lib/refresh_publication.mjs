// Hosted refresh commands are serial writers in a disposable checkout. Keep one
// independent copy of the last successful bytes, including hydrated, ignored
// inputs. A git checkout would discard successful work and miss those inputs.
import { createHash } from "node:crypto";
import {
  constants, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { PINNED_R2_COHORTS } from "../hydrate_r2_inputs.mjs";
import { derivedReleasePinDigests } from "./notice_subject_release_pins.mjs";
import { readHydratedInput } from "./procurement_release_input.mjs";
import { withTempDirSync } from "./with_temp_dir.mjs";

// A Git-only publication must be reproducible after CI rehydrates these same
// releases. The warehouse producer owns changing the releases themselves.
export function hostedReleasePins(root) {
  const pins = new Map();
  const directory = join(root, "ops/first-class-refresh");
  let landCatalog;
  for (const { id } of PINNED_R2_COHORTS) {
    const filename = id.replaceAll("_", "-") + "-release-pin.json";
    const pin = JSON.parse(readFileSync(join(directory, filename), "utf8"));
    if (!pin.datasets?.length) throw new Error(`empty release pin: ${id}`);
    for (const dataset of pin.datasets) {
      if (!dataset.files?.length) throw new Error(`empty release dataset: ${dataset.dataset_id}`);
      for (const { path, sha256 } of dataset.files) {
        if (!path.startsWith("site/data/") || !/^[a-f0-9]{64}$/.test(sha256) || pins.has(path)) {
          throw new Error(`invalid or duplicate release input: ${path}`);
        }
        pins.set(path, sha256);
        if (dataset.dataset_id === "land-project-catalog") landCatalog = path;
      }
    }
  }
  // CI rebuilds the pinned catalog from both its pinned warehouse input
  // and a tracked defaults document. The catalog authenticates the latter.
  if (landCatalog) {
    verifyReleasePins(root, new Map([[landCatalog, pins.get(landCatalog)]]));
    const { path, sha256 } = JSON.parse(readFileSync(join(root, landCatalog), "utf8")).sources.defaults;
    if (path !== "site/data/land_default_ulurp.json" || !/^[a-f0-9]{64}$/.test(sha256) ||
        (pins.has(path) && pins.get(path) !== sha256)) throw new Error("invalid Land defaults binding");
    pins.set(path, sha256);
  }
  // Hydration restores the lookup-tail object, then the hosted workflow derives
  // notice-subject buckets from the procurement group. Those buckets are the
  // verified input for the rest of the run. Every other pin stays on its release.
  if (readHydratedInput(root)) {
    for (const [path, digest] of derivedReleasePinDigests(root)) {
      if (!pins.has(path)) throw new Error(`derived notice-subject bucket is not a release input: ${path}`);
      pins.set(path, digest);
    }
  }
  return pins;
}

export function verifyReleasePins(root, pins) {
  const files = inventory(root, pins.keys());
  for (const [name, sha256] of pins) {
    if (!files.has(name) || createHash("sha256").update(readFileSync(join(root, name))).digest("hex") !== sha256) {
      throw new Error(`missing or mismatched pinned release input: ${name}`);
    }
  }
}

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
function mayAdvance(advanceable, name) {
  for (const entry of advanceable || []) {
    if (name === entry || name.startsWith(entry.endsWith("/") ? entry : `${entry}/`)) return true;
  }
  return false;
}

// Hash and rewrite pins sixteen files at a time. That is the compute-policy
// small-constant ceiling, so each pass is per-file I/O. The literal 16 in the
// window and in the walk must stay the same value.
function resealReleasePinWindow(root, pins, names, start, advanceable, resealed) {
  for (let index = 0; index < 16; index += 1) {
    const name = names[start + index];
    if (name === undefined) return;
    if (!mayAdvance(advanceable, name)) continue;
    const file = join(root, name);
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info?.isFile()) continue;
    const digest = createHash("sha256").update(readFileSync(file)).digest("hex");
    if (pins.get(name) === digest) continue;
    pins.set(name, digest);
    resealed.push(name);
  }
}

// Derived outputs are allowed to replace their release bytes during the
// rebuild. The pin captured before that rebuild still names the previous
// bytes. Reseal only those advanced paths from the files now on disk so the
// publication check authenticates the rebuilt artifact. Every other pin keeps
// the digest it was hydrated with. Returns the paths that advanced, so the
// publisher can refuse a tree whose advanced outputs the committed pins do
// not name.
export function resealAdvancedReleasePins(root, pins, advanceable) {
  const resealed = [];
  const names = [...pins.keys()];
  for (let start = 0; start < names.length; start += 16) {
    resealReleasePinWindow(root, pins, names, start, advanceable, resealed);
  }
  return resealed;
}

// `advanceable` lists release pins this command is the owner of. A successful
// rebuild must keep those bytes: restoring them after the command leaves the
// derived artifacts behind the inputs the next gate reads. Every other pin is
// still restored, so a builder cannot advance a warehouse input as a side effect.
export function withPublicationCheckpoint(root, paths, run, pins = new Map(), advanceable = []) {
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
    verifyReleasePins(root, pins);
    save(inventory(root, paths));
    for (const name of pins.keys()) {
      if (!saved.has(name)) throw new Error(`unchecked release input: ${name}`);
    }
    return run(result => {
      const current = inventory(root, paths);
      if (!result?.error && result?.status === 0) {
        // Some builders also write retired files as a side effect. Keep their
        // Git outputs, but never advance those inputs between hosted commands.
        let restored = 0;
        let advanced = 0;
        for (const name of pins.keys()) {
          if (current.get(name) === saved.get(name)) continue;
          if (mayAdvance(advanceable, name)) {
            advanced++;
            continue;
          }
          copy(backup, root, name);
          restored++;
        }
        if (advanced) console.error(`Kept ${advanced} rebuilt release outputs`);
        if (restored) console.error(`Restored ${restored} pinned release inputs after a successful command`);
        save(restored ? inventory(root, paths) : current);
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
