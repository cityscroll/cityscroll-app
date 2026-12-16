import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function fail(message) {
  throw new Error(message);
}

export function runRecoveryCleanup({ markerPath, command, commandArgs = [], ignoreCommandFailure = false } = {}) {
  if (!markerPath) fail("markerPath is required");
  if (!command) fail("command is required");
  if (existsSync(markerPath)) {
    console.error("::error::D1 write outcome unknown. Keep the generation fenced for reconciliation.");
    return 1;
  }
  const result = spawnSync(command, commandArgs, { stdio: "inherit" });
  if (result.error) throw result.error;
  if (ignoreCommandFailure) return 0;
  return result.status ?? 1;
}

export function main(argv = process.argv.slice(2)) {
  const separator = argv.indexOf("--");
  if (separator < 0 || separator === argv.length - 1) fail("cleanup command is required after --");
  const options = argv.slice(0, separator);
  const markerIndex = options.indexOf("--marker");
  if (markerIndex < 0 || !options[markerIndex + 1]) fail("--marker is required");
  return runRecoveryCleanup({
    markerPath: resolve(options[markerIndex + 1]),
    command: argv[separator + 1],
    commandArgs: argv.slice(separator + 2),
    ignoreCommandFailure: options.includes("--ignore-command-failure"),
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === pathToFileURL(fileURLToPath(import.meta.url)).href) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
