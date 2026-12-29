import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

import {
  COMPILED_RUNTIME_PIN_PATH,
  TESTS_RETIRED_WITH_COMPILED_RUNTIME,
  isRetiredWithCompiledRuntime,
} from "../tools/lib/compiled_runtime_retirement.mjs";

const root = new URL("../", import.meta.url);
const receipt = JSON.parse(
  readFileSync(new URL("test/fixtures/unbundled-module-retirement/replay-receipt.json", root), "utf8"),
);

test("only unbundled browser modules and their listed tests count as retired with the runtime", () => {
  assert.equal(isRetiredWithCompiledRuntime("site/app/core.mjs"), true);
  assert.equal(isRetiredWithCompiledRuntime("./site/app/map_runtime.mjs"), true);
  assert.equal(isRetiredWithCompiledRuntime("site/app/index.html"), false);
  assert.equal(isRetiredWithCompiledRuntime("site/app/nested/core.mjs"), false);
  assert.equal(isRetiredWithCompiledRuntime("site/app-shell.css"), false);
  assert.equal(isRetiredWithCompiledRuntime("site/land_map_model.mjs"), false);
  assert.equal(isRetiredWithCompiledRuntime("test/land_map_marker_selection.test.mjs"), false);
  assert.equal(isRetiredWithCompiledRuntime(""), false);
});

test("every retired path is really gone and the runtime pin that replaces it is present", () => {
  assert.equal(existsSync(new URL(COMPILED_RUNTIME_PIN_PATH, root)), true);
  for (const path of TESTS_RETIRED_WITH_COMPILED_RUNTIME) {
    assert.equal(isRetiredWithCompiledRuntime(path), true, path);
    assert.equal(existsSync(new URL(path, root)), false, path);
  }
});

test("the replay receipt names exactly the modules the rule retires", () => {
  assert.equal(receipt.inputs.retired_module_count, 36);
  for (const module of receipt.inputs.retired_modules) {
    assert.equal(isRetiredWithCompiledRuntime(module.path), true, module.path);
    assert.match(module.sha256, /^[a-f0-9]{64}$/);
    assert.equal(existsSync(new URL(module.path, root)), false, module.path);
  }
  assert.equal(receipt.differences.undeclared_count, 0);
  assert.notEqual(receipt.verdict, "different");
});
