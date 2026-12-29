#!/usr/bin/env node
// Three-way merge of one generated JSON file for tools/publish_refresh_data_commit.sh.
//
//   node tools/merge_refresh_json.mjs <base> <ancestor> <data> <out>
//
// <ancestor> is the file as the data commit was built on, <base> the file on
// the branch it is replayed onto, <data> the file the refresh rebuilt. A
// generated file is often one line, so a line merge sees every change as one
// conflict. This merges by value instead: a key or array item only one side
// changed keeps that side's value, and where both changed the same value the
// refresh's value is kept, the rule the replay applies to a whole file.
// Arrays whose length both sides changed are taken from the refresh.
//
// Writes <out> and exits 0 when the three files parse and the merge can be
// written in the refresh file's own layout. Exits 1 otherwise, and the replay
// takes the refresh file whole.
import { readFileSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** Merged value of one node; `undefined` means the key is absent. */
export function mergeJsonValues(base, ancestor, data) {
  if (isDeepStrictEqual(base, ancestor) || isDeepStrictEqual(base, data)) return data;
  if (isDeepStrictEqual(data, ancestor)) return base;
  if (isPlainObject(base) && isPlainObject(ancestor) && isPlainObject(data)) {
    const merged = {};
    const keys = [...Object.keys(data), ...Object.keys(base).filter((key) => !Object.hasOwn(data, key))];
    for (const key of keys) {
      const value = mergeJsonValues(base[key], ancestor[key], data[key]);
      if (value !== undefined) merged[key] = value;
    }
    return merged;
  }
  if (
    Array.isArray(base) && Array.isArray(ancestor) && Array.isArray(data)
    && base.length === ancestor.length && data.length === ancestor.length
  ) {
    return data.map((item, index) => mergeJsonValues(base[index], ancestor[index], item));
  }
  return data;
}

/** The layout `text` was written in, or null when JSON.stringify cannot reproduce it. */
export function jsonLayout(text) {
  const parsed = JSON.parse(text);
  const newline = text.endsWith("\n") ? "\n" : "";
  for (const indent of [undefined, 2, 4, "\t"]) {
    if (`${JSON.stringify(parsed, null, indent)}${newline}` === text) return { indent, newline };
  }
  return null;
}

/** Merged text, or null when the three texts cannot be merged as JSON. */
export function mergeJsonTexts(baseText, ancestorText, dataText) {
  let layout;
  let values;
  try {
    layout = jsonLayout(dataText);
    values = [baseText, ancestorText, dataText].map((text) => JSON.parse(text));
  } catch {
    return null;
  }
  if (!layout) return null;
  const merged = mergeJsonValues(...values);
  return `${JSON.stringify(merged, null, layout.indent)}${layout.newline}`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [basePath, ancestorPath, dataPath, outPath] = process.argv.slice(2);
  if (!outPath) {
    console.error("usage: merge_refresh_json.mjs <base> <ancestor> <data> <out>");
    process.exit(2);
  }
  const merged = mergeJsonTexts(
    readFileSync(basePath, "utf8"),
    readFileSync(ancestorPath, "utf8"),
    readFileSync(dataPath, "utf8"),
  );
  if (merged === null) process.exit(1);
  writeFileSync(outPath, merged);
}
