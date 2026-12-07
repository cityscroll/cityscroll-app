import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const classifier = fileURLToPath(new URL("../tools/classify_homepage_content.py", import.meta.url));
const html = readFileSync(new URL("../site/start/index.html", import.meta.url), "utf8");
const response = readFileSync(new URL("../site/start/response.mjs", import.meta.url), "utf8");
const htmlFile = "site/start/index.html";
const responseFile = "site/start/response.mjs";
const oldParagraph = "      <p>CityScroll is built by technologists to help New Yorkers follow city government through one shared civic data hub. Pick a starting point below.</p>\n";
const changedCopy = html.replace(oldParagraph, "      <p>Find city records and try our tools.</p>\n");
assert.notEqual(html, changedCopy);

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "homepage-content-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const write = (file, value) => writeFileSync(join(cwd, file), value);
  const commit = () => {
    git("add", ".");
    git("commit", "-qm", "Homepage fixture");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.test");
  git("config", "commit.gpgsign", "false");
  git("config", "core.hooksPath", "/dev/null");
  mkdirSync(join(cwd, "site/start"), { recursive: true });
  write(htmlFile, html);
  write(responseFile, response);
  const base = commit();
  return {
    classify(updatedHtml, { worker = response.replace(html, updatedHtml), extra } = {}) {
      write(htmlFile, updatedHtml);
      write(responseFile, worker);
      if (extra) write("extra.mjs", "export const extra = true;\n");
      return execFileSync("python3", [classifier, base, commit()], { cwd, encoding: "utf8" }).trim();
    },
  };
}

test("plain paragraph edits and removal qualify when both homepage responses match", (t) => {
  const { classify } = fixture(t);
  assert.equal(classify(changedCopy), "true");
  assert.equal(classify(html.replace(oldParagraph, "")), "true");
});

test("the curated links can be edited inside the data hub", (t) => {
  const { classify } = fixture(t);
  const updated = html.replace(">Browse civil service exams</a>", ">Find civil service exams</a>");
  assert.notEqual(updated, html);
  assert.equal(classify(updated), "true");
});

test("changing a destination, layout, or embedded markup requires full CI", (t) => {
  const { classify } = fixture(t);
  assert.equal(classify(html.replace("/browse/exams/", "/about.html")), "false");
  assert.equal(classify(html.replace('class="start-main"', 'class="new-layout"')), "false");
  assert.equal(classify(html.replace(oldParagraph, "      <p><strong>Browse</strong></p>\n")), "false");
});

test("Worker code, parity drift, and mixed Git changes require full CI", (t) => {
  const { classify } = fixture(t);
  assert.equal(classify(changedCopy, { worker: response }), "false");
  assert.equal(classify(changedCopy, { worker: response.replace(html, changedCopy) + "\nexport {};\n" }), "false");
  assert.equal(classify(changedCopy, { extra: true }), "false");
});
