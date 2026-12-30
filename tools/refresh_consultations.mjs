import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireConsultationSources, acquireExtendedConsultations } from "../site/consultation_acquisition.mjs";
import { currentConsultations } from "../site/consultation_documents.mjs";
import { consultationPages } from "./lib/consultation_pages.mjs";

const defaultRoot = dirname(dirname(fileURLToPath(import.meta.url)));

export function consultationRefreshDisabled({ root = defaultRoot, env = process.env } = {}) {
  const value = String(env.CITYSCROLL_CONSULTATIONS_REFRESH || "").toLowerCase();
  return ["off", "0", "false", "disabled"].includes(value) || existsSync(join(root, ".consultations-refresh.off"));
}

export async function runConsultationRefresh({ root = defaultRoot, asOf = new Date().toISOString(), fetchImpl = globalThis.fetch, env = process.env, transportOptions = {} } = {}) {
  const output = join(root, "site/data/consultations.json");
  const previous = existsSync(output) ? JSON.parse(readFileSync(output, "utf8")) : null;
  if (consultationRefreshDisabled({ root, env })) {
    return { status: "skipped", reason: "kill_switch", materialization: previous, observations: [], receipt: { schema: "cityscroll.consultation_source_observation.v1", observed_at: asOf, failures: 0, last_good_preserved: true, kill_switch: true } };
  }
  const result = await acquireConsultationSources({ fetchImpl, asOf, previous, transportOptions });
  let materialization = result.materialization;
  let observations = result.observations;
  if (materialization && !result.receipt.last_good_preserved) {
    const extended = await acquireExtendedConsultations({ fetchImpl, asOf, previous, transportOptions });
    materialization = { ...materialization, extended_consultations: extended.extended_consultations };
    observations = [...observations, ...extended.observations];
  }
  if (materialization) {
    writeFileSync(output, `${JSON.stringify(materialization, null, 2)}\n`);
    // Each page prints the time of the reading it was made from. The hosted
    // refresh leaves out the build step that writes them, because that step
    // also writes a pinned meetings file, so they are written here.
    for (const [path, page] of consultationPages(currentConsultations(materialization))) {
      mkdirSync(join(root, "site", path), { recursive: true });
      writeFileSync(join(root, "site", path, "index.html"), page);
    }
  }
  // Soft-only failures (Microsoft Forms loading shells) rematerialize and stay
  // green; blocking publisher failures preserve last-good and fail visibly.
  const status = (result.receipt.blocking_failures || 0) > 0 ? "degraded" : "succeeded";
  return { status, ...result, materialization, observations };
}

/**
 * A degraded acquisition — any blocking publisher source that did not verify —
 * fails the scheduled producer even when the last verified materialization was
 * preserved. Exiting zero there let the dataset age out behind green runs while
 * production kept refusing to publish it, so degradation is a visible failure
 * for every caller: the dedicated scheduled refresh, the bundled first-class
 * refresh, and a hand-run refresh alike. Soft failures on Microsoft Forms
 * loading shells (which cannot prove open_now) rematerialize and stay green.
 * The kill switch stays a clean, intentional skip.
 */
export function consultationRefreshExitCode(result) {
  return result?.status === "degraded" ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runConsultationRefresh().then((result) => {
    process.stdout.write(`${JSON.stringify({ status: result.status, failures: result.receipt.failures, last_good_preserved: result.receipt.last_good_preserved })}\n`);
    process.exitCode = consultationRefreshExitCode(result);
  }).catch((error) => {
    process.stderr.write(`consultation refresh failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}
