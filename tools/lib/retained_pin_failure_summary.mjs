#!/usr/bin/env node
// One line per publisher failure a retained pin receipt recorded. The
// scheduler keeps only the tail of the warehouse data pull request output, so
// the step that kept a prior release names the publisher's own reason next to
// its refusal instead of a bare upload_failure.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const LINE_CHARS = 400;

// A thrown Error prints its message first and the stack after it.
function isErrorMessage(line) {
  const head = line.split(":", 1)[0];
  return head.endsWith("Error") && !head.includes(" ");
}

function causeLine(text) {
  const lines = String(text || "").split("\n").map((line) => line.trim()).filter(Boolean);
  return lines.find(isErrorMessage) || lines.at(-1) || "";
}

function describe(failure) {
  const cause = causeLine(failure.stderr_tail)
    || failure.error
    || (failure.signal ? `killed by ${failure.signal}` : `exit status ${failure.exit_status ?? "unknown"}`);
  const what = failure.rollback_to ? `${failure.dataset_id} rollback to ${failure.rollback_to}` : failure.dataset_id;
  return `${what}: ${cause}`.slice(0, LINE_CHARS);
}

export function failureLines(receipt) {
  const failures = receipt?.publication_failures || [];
  const named = new Set(failures.map((failure) => failure.dataset_id));
  const unexplained = (receipt?.gaps || []).filter((gap) => !named.has(gap.dataset_id));
  return [
    ...failures.map(describe),
    ...unexplained.map((gap) => `${gap.dataset_id}: ${gap.reason}`),
  ];
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const at = process.argv.indexOf("--receipt");
  const path = at === -1 ? null : process.argv[at + 1];
  if (!path) {
    console.error("usage: retained_pin_failure_summary.mjs --receipt <path>");
    process.exit(2);
  }
  let receipt;
  try {
    receipt = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    console.log(`no readable retained pin receipt at ${path}: ${error.code || error.message}`);
    process.exit(0);
  }
  for (const line of failureLines(receipt)) console.log(line);
}
