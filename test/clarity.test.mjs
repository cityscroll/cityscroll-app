import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SITE_DIR = fileURLToPath(new URL("../site", import.meta.url));

function walkSiteFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "data" || entry.name === "assets") continue;
      walkSiteFiles(full, out);
    } else if (/\.(html|js|mjs)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

test("Microsoft Clarity loader site/clarity.js has been removed", () => {
  assert.equal(existsSync(join(SITE_DIR, "clarity.js")), false, "site/clarity.js should not exist");
});

test("no site HTML or JS document references Microsoft Clarity loader, project id, or mask attributes", () => {
  const forbidden = /clarity\.js|clarity\.ms|xusuca7gsv|data-clarity-mask|Microsoft Clarity/i;
  const offenders = [];
  for (const file of walkSiteFiles(SITE_DIR)) {
    const src = readFileSync(file, "utf8");
    if (forbidden.test(src)) {
      offenders.push(file.slice(SITE_DIR.length + 1));
    }
  }
  assert.deepEqual(offenders, [], `unexpected Clarity reference(s) in site/: ${offenders.join(", ")}`);
});
