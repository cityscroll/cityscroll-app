#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { renderDataHealthPage } from "../site/data_health_page.mjs";
import { buildBareRecordScorecard } from "./audit_bare_records.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUTPUT = join(ROOT, "site/data-health/index.html");

export function dataHealthPageHtml(root = ROOT) {
  const projection = JSON.parse(readFileSync(join(root, "site/data/source_health_public.json"), "utf8"));
  const firstClassPath = join(root, "site/data/first_class_freshness_report.json");
  const firstClassReport = existsSync(firstClassPath)
    ? JSON.parse(readFileSync(firstClassPath, "utf8"))
    : null;
  return renderDataHealthPage(projection, {
    firstClassReport,
    // The page is a committed artifact. Skip gitignored release overlays so
    // the check still matches after CI hydrates them.
    bareRecordScorecard: buildBareRecordScorecard({ root, committedOnly: true }),
  });
}

function main() {
  const html = dataHealthPageHtml(ROOT);
  const current = existsSync(OUTPUT) ? readFileSync(OUTPUT, "utf8") : null;
  const check = process.argv.includes("--check");
  // Check mode is read-only. Every mutation below lives in the write branch.
  if (check) {
    if (current !== html) {
      throw new Error("Data health page is stale; rebuild it from site/data/source_health_public.json");
    }
    console.log("Data health page ok");
    return;
  }
  if (!check) {
    if (current === html) {
      console.log("Data health page unchanged");
      return;
    }
    mkdirSync(dirname(OUTPUT), { recursive: true });
    writeFileSync(OUTPUT, html);
    console.log("wrote", OUTPUT);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
