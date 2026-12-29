import { readFileSync } from "node:fs";

// The browser application is the compiled runtime. These lists no longer name
// raw site/app modules. Source extraction reads the public shell and the shared
// modules that still live in this repository.
export const SITE_MODULES = [];

export const ROUTE_ISLAND_MODULES = [];

export const SOURCE_ONLY_MODULES = [];

// Primitives an application module used to declare inline and now imports from site/.
// Source extraction in tests reads the concatenation, so the declaration stays in it.
export const SHARED_SOURCE_MODULES = [
  "procurement_pin.mjs",
  "land_phase_label.mjs",
  "meeting_outcome_read.mjs",
  "deeplink_filter.mjs",
  "notice_subject_client.mjs",
];

export function readSiteSource() {
  const html = readFileSync(new URL("../../site/index.html", import.meta.url), "utf8");
  const appShellCss = readFileSync(new URL("../../site/app-shell.css", import.meta.url), "utf8");
  const listPivots = readFileSync(new URL("../../site/list_entity_pivots.mjs", import.meta.url), "utf8");
  const shared = SHARED_SOURCE_MODULES.map((name) =>
    readFileSync(new URL(`../../site/${name}`, import.meta.url), "utf8"),
  );
  return [html, appShellCss, listPivots, ...shared].join("\n");
}

export const SITE_SOURCE = readSiteSource();
