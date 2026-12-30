#!/usr/bin/env node
/**
 * Move the pins of releases that another job publishes.
 *
 * Pages are built from pinned releases. A dataset whose publisher does not write
 * its own pin stays at the old release in every build: on 2026-12-29 the agency
 * pages were still built from fiscal and certification files pinned on December
 * 13 whose contents dated from August. For each dataset below this reads the
 * file production serves and, when its release is newer than the pin, writes that
 * release, hash and size into the pin. It reads only public files, one at a time.
 *
 * Usage: node tools/adopt_served_releases.mjs [--worktree <checkout>] [--dataset <id,id>]
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { publicDataPath } from "./hydrate_lookup_tail_release.mjs";
import { splicePinDataset } from "./lib/linked_release_generation.mjs";
import { LOOKUP_TAIL_PIN } from "./lib/release_input_paths.mjs";

/** Pinned page inputs whose publisher is the daily read of slow City sources. */
export const PUBLISHED_ELSEWHERE = Object.freeze([
  "agency-fiscal-agency-index",
  "exam-certification-agency-refs",
  "mih-project-lookup",
  "official-committee-memberships-lookup",
  "official-lobby-influence-lookup",
  "ulurp-recommendations-lookup",
]);

const RELEASE_ID = /^\d{8}T\d{6}Z-[0-9a-f]{12}$/;

export async function adoptServedReleases({ pinText, datasets = PUBLISHED_ELSEWHERE, fetchImpl = fetch }) {
  const pin = JSON.parse(pinText);
  const pinned = new Map(pin.datasets.map((row) => [row.dataset_id, row]));
  const rows = [];
  let text = pinText;
  for (const id of datasets) {
    const held = pinned.get(id);
    if (!held || held.files.length !== 1) throw new Error(`${id} is not a one-file row of the pin`);
    const [{ path }] = held.files;
    const response = await fetchImpl(new URL(publicDataPath(path), pin.origin), { signal: AbortSignal.timeout(60_000) });
    const [dataset, release] = String(response.headers.get("x-cityscroll-data-release") || "").split("@");
    if (!response.ok || dataset !== id || !RELEASE_ID.test(release || "")) {
      rows.push({ dataset_id: id, status: "kept", reason: `http ${response.status}, release ${dataset || "not named"}` });
      continue;
    }
    // Release ids start with their time, so text order is time order.
    if (release <= held.release_id) {
      rows.push({ dataset_id: id, status: "current" });
      continue;
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    JSON.parse(bytes);
    text = splicePinDataset(text, id, {
      ...held, release_id: release, files: [{ path, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length }],
    });
    rows.push({ dataset_id: id, status: "adopted", from: held.release_id, to: release });
  }
  return { text, rows };
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const value = (flag) => (process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : null);
  const file = join(resolve(value("--worktree") || fileURLToPath(new URL("..", import.meta.url))), LOOKUP_TAIL_PIN);
  const pinText = readFileSync(file, "utf8");
  const { text, rows } = await adoptServedReleases({ pinText, datasets: value("--dataset")?.split(",") });
  if (text !== pinText) writeFileSync(file, text);
  for (const row of rows) console.log(Object.values(row).join(" "));
}
