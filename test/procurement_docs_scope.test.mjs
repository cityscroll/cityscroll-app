import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const classifier = fileURLToPath(new URL("../tools/classify_procurement_docs.py", import.meta.url));

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "procurement-docs-scope-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const write = (rel, value) => {
    const abs = join(cwd, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, value);
  };
  const commit = () => {
    git("add", ".");
    git("commit", "-qm", "Procurement fixture");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.test");
  git("config", "commit.gpgsign", "false");
  git("config", "core.hooksPath", "/dev/null");
  write("README.md", "seed\n");
  const base = commit();
  return {
    classify(files) {
      for (const [rel, value] of Object.entries(files)) {
        write(rel, value);
      }
      return execFileSync("python3", [classifier, base, commit()], { cwd, encoding: "utf8" }).trim();
    },
  };
}

test("procurement parser, shard, listing, and test edits qualify for the fast path", (t) => {
  const { classify } = fixture(t);
  assert.equal(
    classify({
      "warehouse/lib/navigator_rfx_document_facts.mjs": "export const v = 1;\n",
      "warehouse/lib/document_reader.mjs": "export const ocr = true;\n",
      "warehouse/lib/tier2_document_facts.mjs": "export const t2 = true;\n",
      "tools/refresh_open_procurement_documents.mjs": "// refresh\n",
      "site/data/procurement_documents.json": "{}\n",
      "site/data/procurement_documents/rfx-38911.json": "{}\n",
      "site/data/procurement_documents/cr-20261028017.json": "{}\n",
      "site/data/open_notice_document_listings.json": "{}\n",
      "test/navigator_rfx_document_facts.test.mjs": "// test\n",
    }),
    "true",
  );
});

test("mixed frontend, worker, workflow, or unrelated data edits require full CI", (t) => {
  for (const extra of [
    "site/index.html",
    "worker/src/index.mjs",
    ".github/workflows/ci.yml",
    "site/data/money_open_solicitations.json",
    "tools/classify_procurement_docs.py",
  ]) {
    const { classify } = fixture(t);
    assert.equal(
      classify({
        "warehouse/lib/navigator_rfx_document_facts.mjs": "export const v = 1;\n",
        [extra]: "changed\n",
      }),
      "false",
      `${extra} must require full CI`,
    );
  }
});
