import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SITE = path.join(ROOT, "site");
const PAGES = ["index.html", "about.html", "data.html", "stats.html", "api.html", "changelog.html", "standards.html"];
const BLOCKING_BUDGET = 25 * 1024;

function run(args, cwd) {
  const result = spawnSync(args[0], args.slice(1), { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `${args.join(" ")}\n${result.stdout}\n${result.stderr}`);
  return result;
}

test("the built parser-blocking dictionary stays within 25 KiB gzipped", () => {
  const artifact = fs.mkdtempSync(path.join("/tmp", "i18n-critical-"));
  fs.mkdirSync(artifact, { recursive: true });
  for (const page of PAGES) fs.copyFileSync(path.join(SITE, page), path.join(artifact, page));
  fs.copyFileSync(path.join(SITE, "i18n.js"), path.join(artifact, "i18n.js"));
  fs.cpSync(path.join(SITE, "i18n"), path.join(artifact, "i18n"), { recursive: true });
  const before = JSON.parse(spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "-e", "global.window={};require(process.argv[1]);process.stdout.write(JSON.stringify(window.STRINGS.en));", path.join(SITE, "i18n.js")], { encoding: "utf8" }).stdout);
  run(["python3", path.join(ROOT, "tools/stamp_i18n_assets.py"), "--site-root", artifact, "--stamp"], ROOT);
  const blocking = fs.readFileSync(path.join(artifact, "i18n.js"));
  const gzipped = zlib.gzipSync(blocking, { level: 6 }).length;
  assert.ok(gzipped <= BLOCKING_BUDGET, `blocking i18n.js gzip ${gzipped} exceeds ${BLOCKING_BUDGET}`);
  assert.match(blocking.toString("utf8"), /EN_CATALOG_COMPLETE = false/);
  assert.match(blocking.toString("utf8"), /i18n\/en\/deferred\.js/);
  const deferred = fs.readFileSync(path.join(artifact, "i18n/en/deferred.js"), "utf8");
  const payload = deferred.match(/^  var catalog = (\{.*\});$/m);
  assert.ok(payload, "deferred catalog must assign the remaining English keys");
  const rest = JSON.parse(payload[1]);
  const shell = JSON.parse(spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "-e", "global.window={};require(process.argv[1]);process.stdout.write(JSON.stringify(window.STRINGS.en));", path.join(artifact, "i18n.js")], { encoding: "utf8" }).stdout);
  const merged = { ...shell, ...rest };
  assert.deepEqual(Object.keys(merged).sort(), Object.keys(before).sort());
  for (const key of Object.keys(before)) assert.equal(merged[key], before[key], key);
  assert.equal(shell.skip_to_content, before.skip_to_content);
  assert.ok(rest.guide_text_a79aae29f4b3dde6, "guide copy stays off the blocking script");
  run(["python3", path.join(ROOT, "tools/stamp_i18n_assets.py"), "--site-root", artifact, "--verify-built"], ROOT);
  fs.rmSync(artifact, { recursive: true, force: true });
});
