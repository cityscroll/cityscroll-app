/**
 * Finds the document reader this process should use. The variable names an ES
 * module that fulfils document_reader_contract.mjs; without it the built-in
 * reader is used. A variable that names no usable reader is an error, because
 * reading on with a different reader would hide that the wrong one ran.
 *
 * An external reader must not call this repository's `readDocument`, which
 * would hand the document straight back to it.
 */
import { statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { validateReaderModule } from "./document_reader_contract.mjs";

export const DOCUMENT_READER_VARIABLE = "CITYSCROLL_DOCUMENT_READER";
/** Raise the version when the built-in reader's output changes. */
export const BUILT_IN_READER_IDENTITY = Object.freeze({ name: "built-in", version: "1" });

const loaded = new Map();

async function loadReader(file) {
  const refuse = (problem, cause) => new Error(`${DOCUMENT_READER_VARIABLE} is ${file}, which cannot be used: ${problem}`, { cause });
  if (!path.isAbsolute(file)) throw refuse("it must be an absolute path");
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) throw refuse("there is no file there");
  let mod;
  try {
    mod = await import(pathToFileURL(file).href);
  } catch (error) {
    throw refuse(`it could not be imported: ${error?.message ?? error}`, error);
  }
  const problems = validateReaderModule(mod);
  if (problems.length) throw refuse(problems.join("; "));
  return mod;
}

/** The external reader module, or null when none is configured. Each path is imported once. */
export async function resolveDocumentReader({ env = process.env } = {}) {
  const file = env[DOCUMENT_READER_VARIABLE];
  if (!file) return null;
  if (!loaded.has(file)) loaded.set(file, loadReader(file));
  return loaded.get(file);
}

/** Name and version of the reader in use, and whether it is `external` or `built-in`. */
export async function activeDocumentReader({ env = process.env } = {}) {
  const external = await resolveDocumentReader({ env });
  const { name, version } = external?.readerIdentity ?? BUILT_IN_READER_IDENTITY;
  return { name, version, source: external ? "external" : "built-in" };
}
