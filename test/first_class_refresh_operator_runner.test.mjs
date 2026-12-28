import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = new URL("../", import.meta.url);

test("operator refresh preflight alerts on refusal and restores incidental tracked writes", async () => {
  const { stdout } = await run("bash", ["ops/first-class-refresh/test-preflight.sh"], {
    cwd: root,
    env: process.env,
  });
  assert.match(stdout, /all preflight cases passed/);
  assert.match(stdout, /dirty default branch refuses/);
  assert.match(stdout, /checkout is clean on the default branch/);
});
