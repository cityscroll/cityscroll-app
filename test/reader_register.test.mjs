import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const SCRIPT = "test/standards/reader_register.py";

function runLint(patch) {
  const code = String.raw`
import contextlib, importlib.util, io, json
from pathlib import Path
spec = importlib.util.spec_from_file_location("reader_register", Path("${SCRIPT}"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
strings = module.english_strings()
${patch}
module.english_strings = lambda: strings
out = io.StringIO()
with contextlib.redirect_stdout(out):
    status = module.main()
print(json.dumps({"status": status, "output": out.getvalue()}))
`;
  const result = spawnSync("python3", ["-c", code], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("the reader-register lint passes on the current English catalog", () => {
  const result = spawnSync("python3", [SCRIPT], { encoding: "utf8" });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /^reader-register OK/);
});

test("the preflight and the CI static-standards family both run the lint", () => {
  // The preflight banner named this lint from the day it was added, but no
  // line ran it, so copy that tripped it accumulated unseen.
  const preflight = readFileSync("tools/preflight-required-checks.sh", "utf8");
  const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
  assert.match(preflight, /^\s*run_and_fail python3 test\/standards\/reader_register\.py$/m);
  assert.match(
    workflow,
    /if: matrix\.family == 'static-standards'\n\s+run: python3 test\/standards\/reader_register\.py\n/,
  );
});

test("a new developer-register string fails even while known strings remain", () => {
  const result = runLint(`strings["new_copy_key"] = "These two records are joined on a shared key."`);
  assert.equal(result.status, 1);
  assert.match(result.output, /FAIL: new_copy_key uses developer-register join mechanics/);
  assert.doesNotMatch(result.output, /guide_text_/);
});

test("the known-string list can only shrink", () => {
  const rewritten = runLint(`strings["outcome_prompt_self_report"] = "Share what happened if you choose."`);
  assert.equal(rewritten.status, 1);
  assert.match(
    rewritten.output,
    /FAIL: outcome_prompt_self_report no longer trips this lint; remove it from KNOWN_DEVELOPER_REGISTER_KEYS/,
  );
  const removed = runLint(`del strings["outcome_prompt_self_report"]`);
  assert.equal(removed.status, 1);
  assert.match(removed.output, /FAIL: outcome_prompt_self_report no longer trips this lint/);
});

test("a public action that says join is not developer register", () => {
  const result = runLint(`strings = {key: strings[key] for key in ("join_online", "guide_text_f4fd1726678b2abd") if key in strings}
module.KNOWN_DEVELOPER_REGISTER_KEYS = set()`);
  assert.equal(result.status, 0, result.output);
});
