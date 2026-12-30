// Paths that left this repository when public pages moved to the compiled
// application runtime. Registries and retained evidence records still name
// them; the code they name ships inside the runtime pinned by
// ops/application-runtime-release-pin.json, and the listed tests exercised
// only that code.

export const COMPILED_RUNTIME_PIN_PATH = "ops/application-runtime-release-pin.json";

/** Directory the unbundled browser modules lived in; no module is kept there. */
export const COMPILED_RUNTIME_RETIRED_MODULE_DIRECTORY = "site/app";

const RETIRED_MODULE_PATTERN = /^site\/app\/[A-Za-z0-9_-]+\.mjs$/;

export const TESTS_RETIRED_WITH_COMPILED_RUNTIME = Object.freeze([
  "test/contextual_ux_empty_investigation.test.mjs",
  "test/land_map_performance_and_failure.test.mjs",
  "test/land_selection_readable_authority.test.mjs",
]);

/** True for an unbundled browser module path, or a test that covered only such modules. */
export function isRetiredWithCompiledRuntime(refPath) {
  const clean = String(refPath || "").replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "");
  return RETIRED_MODULE_PATTERN.test(clean) || TESTS_RETIRED_WITH_COMPILED_RUNTIME.includes(clean);
}
