#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildFollowingViewModel, renderFollowingDocument } from "../site/following_view.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const output = join(ROOT, "site/following/index.html");
const suggestedTemplates = JSON.parse(readFileSync(join(ROOT, "site/data/following_procurement_suggestions.json"), "utf8"));
// The empty return-link interpolation is its own template line. The served
// page does not keep that blank line, so the publication check collapses it.
const html = renderFollowingDocument(buildFollowingViewModel({}, suggestedTemplates), {
  i18nAssetVersion: "__I18N_ASSET_VERSION__",
}).replace(
  '<section class="following-hero">\n\n',
  '<section class="following-hero">\n',
);
const current = existsSync(output) ? readFileSync(output, "utf8") : null;
const check = process.argv.includes("--check");

if (current !== html) {
  if (check) {
    console.error("Following build document is stale");
    process.exit(1);
  }
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, html);
  console.log("wrote", output);
} else {
  console.log(check ? "Following page ok" : "Following page unchanged");
}
