#!/usr/bin/env node
// Offline pinned replay proving the MCP connector (`list_leads`, `get_lead`, `get_case`)
// answers the hub's frozen question set (18 suggested questions + 1 count/out_of question
// per published lead) with every expected fact and every match label intact.
//
// Starts `node tools/serve_local_mcp.mjs --leads-only --port 0 --data-plane-dir <frozen dir>`
// as a real child process over the committed lead file and frozen case directory.
// No language model is called and no outbound request leaves this machine.
//
// Usage:
//   node tools/replay_hub_mcp_questions.mjs                  # run replay and verify committed receipt
//   node tools/replay_hub_mcp_questions.mjs --write-receipt  # regenerate committed receipt

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { LEAD_CASE_LABELS, LEAD_MATCH_STATUSES } from "../capabilities/leads.mjs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
export const LEADS_FILE_PATH = "site/data/leads.json";
export const QUESTION_SET_PATH = "test/fixtures/leads/hub-question-set.json";
export const CASE_DIR_PATH = "test/fixtures/leads/replay-cases";
export const RECEIPT_PATH = "test/fixtures/leads/hub-question-replay-receipt.json";
export const RECEIPT_SCHEMA = "cityscroll.hub_mcp_question_replay_receipt.v1";

const ALLOWED_CASE_LABELS = new Set(LEAD_CASE_LABELS);
const WITHHELD_LABELS = new Set(["shared_name", "contradicted", "homonym"]);

const sha256File = (relPath) => createHash("sha256").update(readFileSync(resolve(ROOT, relPath))).digest("hex");

/** Spawn `node tools/serve_local_mcp.mjs --leads-only --port 0 --data-plane-dir <dir>` and return `{ url, close }`. */
export async function spawnLocalMcpServer(caseDir = resolve(ROOT, CASE_DIR_PATH)) {
  const child = spawn(
    process.execPath,
    [resolve(ROOT, "tools/serve_local_mcp.mjs"), "--leads-only", "--port", "0", "--data-plane-dir", caseDir],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const url = await new Promise((resolveUrl, rejectUrl) => {
    let buffer = "";
    const onData = (chunk) => {
      buffer += String(chunk);
      const firstLine = buffer.split("\n")[0]?.trim();
      if (firstLine && /^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(firstLine)) {
        child.stdout.off("data", onData);
        resolveUrl(firstLine);
      }
    };
    child.stdout.on("data", onData);
    child.once("error", rejectUrl);
    child.once("exit", (code) => rejectUrl(new Error(`serve_local_mcp exited early (${code}): ${stderr}`)));
  });
  const close = () => new Promise((done) => {
    if (child.exitCode !== null) return done();
    child.once("exit", () => done());
    child.kill("SIGTERM");
  });
  return { url, close };
}

async function callMcpTool(url, id, name, args) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
  });
  if (!response.ok) throw new Error(`MCP HTTP ${response.status} calling ${name}`);
  const payload = await response.json();
  if (payload.error) throw new Error(`MCP JSON-RPC error calling ${name}: ${payload.error.message}`);
  if (payload.result?.isError) throw new Error(`MCP tool error calling ${name}: ${payload.result.content?.[0]?.text}`);
  return {
    text: payload.result?.content?.[0]?.text || "",
    data: payload.result?.structuredContent ?? null,
  };
}

/** Verify no returned case or match leaks a withheld label or drops its label. */
export function assertCaseLabelsIntact(casesPayload, errors, context) {
  if (!casesPayload) return;
  if (Array.isArray(casesPayload.cases)) {
    for (const row of casesPayload.cases) {
      if (!row?.label || !ALLOWED_CASE_LABELS.has(row.label)) {
        errors.push(`${context}: case ${row?.id || "?"} missing or disallowed label (${row?.label})`);
      }
      if (WITHHELD_LABELS.has(row?.label)) {
        errors.push(`${context}: withheld label ${row.label} leaked on case ${row.id}`);
      }
    }
  }
  if (casesPayload.case) {
    const item = casesPayload.case;
    if (!item.label || !ALLOWED_CASE_LABELS.has(item.label)) {
      errors.push(`${context}: single case ${item.id} missing or disallowed label (${item.label})`);
    }
    if (Array.isArray(item.also)) {
      for (const extra of item.also) {
        if (!extra?.label || !ALLOWED_CASE_LABELS.has(extra?.label)) {
          errors.push(`${context}: related lead ${extra?.lead} missing or disallowed label (${extra?.label})`);
        }
      }
    }
  }
}

function labelsEqual(actual, expected) {
  if (expected === null) return actual === null;
  if (!actual || typeof actual !== "object") return false;
  return LEAD_MATCH_STATUSES.every((status) => Number(actual[status] ?? 0) === Number(expected[status] ?? 0));
}

function hasAllLabelNumbers(labels) {
  return LEAD_MATCH_STATUSES.every((status) => typeof labels[status] === "number");
}

function checkListLeadsRows(rows, errors) {
  for (const row of rows || []) {
    if (row.labels !== null && !hasAllLabelNumbers(row.labels)) {
      errors.push(`list_leads returned incomplete labels for ${row.slug}`);
    }
  }
}

function verifyExpectedLead(expLead, leadMap, allSlugs, errors) {
  const got = leadMap.get(expLead.slug);
  if (!got) {
    errors.push(`missing get_lead result for ${expLead.slug}`);
    return;
  }
  if (got.data.count !== expLead.count) {
    errors.push(`${expLead.slug}: count=${got.data.count}, expected ${expLead.count}`);
  }
  if (got.data.out_of !== expLead.out_of) {
    errors.push(`${expLead.slug}: out_of=${got.data.out_of}, expected ${expLead.out_of}`);
  }
  if (!labelsEqual(got.data.labels, expLead.labels)) {
    errors.push(`${expLead.slug}: labels=${JSON.stringify(got.data.labels)}, expected ${JSON.stringify(expLead.labels)}`);
  }
  if (!Array.isArray(got.data.does_not_show) || !got.data.does_not_show.includes(expLead.does_not_show_line)) {
    errors.push(`${expLead.slug}: missing expected does_not_show line`);
  }
  if (!allSlugs.has(expLead.slug)) {
    errors.push(`${expLead.slug}: absent from list_leads`);
  }
}

function verifyCaseCheck(check, casePayloads, errors) {
  if (!check) return;
  const match = casePayloads.find((entry) => (check.id ? entry.args?.id === check.id : entry.args?.lead === check.lead));
  if (!match) {
    errors.push(`missing get_case call for ${check.id || check.lead}`);
    return;
  }
  if (check.expected_available) {
    if (check.id) {
      if (match.data.availability !== "complete" || match.data.case?.id !== check.id) {
        errors.push(`expected single case ${check.id}, got availability=${match.data.availability}`);
      }
      return;
    }
    if (!match.data.available) {
      errors.push(`expected cases available for ${check.lead}, got unavailable (${match.data.reason})`);
    }
    if (check.expected_min_withheld && Number(match.data.rows_withheld || 0) < check.expected_min_withheld) {
      errors.push(`expected >=${check.expected_min_withheld} withheld rows for ${check.lead}, got ${match.data.rows_withheld}`);
    }
    if (check.expected_case_id && !match.data.cases?.some((row) => row.id === check.expected_case_id)) {
      errors.push(`expected case id ${check.expected_case_id} in get_case(${check.lead})`);
    }
    return;
  }
  if (match.data.available !== false || !match.data.reason) {
    errors.push(`expected honest unavailable reason for ${check.lead}`);
  }
}

function appendSlugs(target, rows) {
  for (const lead of rows || []) target.push(lead.slug);
}

async function fetchAllLeadSlugs(serverUrl, rpcState) {
  const slugs = [];
  let offset = 0;
  while (offset !== null) {
    const { data } = await callMcpTool(serverUrl, rpcState.nextId++, "list_leads", { limit: 20, offset });
    appendSlugs(slugs, data.leads);
    offset = data.next_offset ?? null;
  }
  return new Set(slugs);
}

async function evaluateOneQuestion(serverUrl, item, allSlugs, rpcState) {
  const errors = [];
  const stepsWalked = [];

  if (item.expected?.gap) {
    for (const step of item.tool_path || []) {
      await callMcpTool(serverUrl, rpcState.nextId++, step.tool, step.args || {});
      stepsWalked.push(step.tool);
    }
    return {
      id: item.id,
      kind: item.kind,
      status: "gap",
      tools_called: stepsWalked,
      missing_fields: item.expected.missing_fields || [],
      gap_reason: item.expected.reason,
      errors,
    };
  }

  const leadEntries = [];
  const casePayloads = [];
  for (const step of item.tool_path || []) {
    const { data, text } = await callMcpTool(serverUrl, rpcState.nextId++, step.tool, step.args || {});
    stepsWalked.push(step.tool);
    if (step.tool === "list_leads") {
      checkListLeadsRows(data.leads, errors);
    } else if (step.tool === "get_lead") {
      if (data.availability !== "complete" || !data.lead) {
        errors.push(`get_lead(${step.args?.slug}) returned availability=${data.availability}`);
      } else {
        leadEntries.push([data.lead.slug, { data: data.lead, text }]);
      }
    } else if (step.tool === "get_case") {
      assertCaseLabelsIntact(data, errors, `${item.id}:get_case`);
      casePayloads.push({ args: step.args, data });
    }
  }

  const leadMap = new Map(leadEntries);
  for (const expLead of item.expected?.leads || []) {
    verifyExpectedLead(expLead, leadMap, allSlugs, errors);
  }
  verifyCaseCheck(item.expected?.case_check, casePayloads, errors);

  return {
    id: item.id,
    kind: item.kind,
    status: errors.length ? "fail" : "pass",
    tools_called: stepsWalked,
    errors,
  };
}

/** Run the full offline MCP replay against the frozen question set. */
export async function runHubMcpQuestionReplay({
  questionSetPath = QUESTION_SET_PATH,
  caseDirPath = CASE_DIR_PATH,
} = {}) {
  const questionSet = JSON.parse(readFileSync(resolve(ROOT, questionSetPath), "utf8"));
  const server = await spawnLocalMcpServer(resolve(ROOT, caseDirPath));
  const rpcState = { nextId: 1 };
  const results = [];
  try {
    const allSlugs = await fetchAllLeadSlugs(server.url, rpcState);
    for (const item of questionSet.questions) {
      results.push(await evaluateOneQuestion(server.url, item, allSlugs, rpcState));
    }
  } finally {
    await server.close();
  }

  const passed = results.filter((row) => row.status === "pass").length;
  const failed = results.filter((row) => row.status === "fail").length;
  const gaps = results.filter((row) => row.status === "gap").length;

  return {
    schema: RECEIPT_SCHEMA,
    command: "node tools/replay_hub_mcp_questions.mjs",
    inputs: {
      question_set: { path: questionSetPath, sha256: sha256File(questionSetPath) },
      leads_file: { path: LEADS_FILE_PATH, sha256: sha256File(LEADS_FILE_PATH) },
      case_index: { path: `${caseDirPath}/data/leads/index.json`, sha256: sha256File(`${caseDirPath}/data/leads/index.json`) },
    },
    totals: {
      questions: results.length,
      passed,
      failed,
      gaps,
    },
    verdict: failed === 0 ? "pass" : "fail",
    results,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const writeReceipt = process.argv.includes("--write-receipt");
  const receipt = await runHubMcpQuestionReplay();
  if (writeReceipt) {
    writeFileSync(resolve(ROOT, RECEIPT_PATH), `${JSON.stringify(receipt, null, 2)}\n`);
    console.log(`wrote ${RECEIPT_PATH}: ${receipt.totals.passed} pass, ${receipt.totals.gaps} gap, ${receipt.totals.failed} fail`);
  } else {
    const committed = JSON.parse(readFileSync(resolve(ROOT, RECEIPT_PATH), "utf8"));
    const matches = JSON.stringify(receipt) === JSON.stringify(committed);
    console.log(`hub MCP question replay: ${receipt.totals.passed} pass, ${receipt.totals.gaps} gap, ${receipt.totals.failed} fail (receipt match: ${matches})`);
    if (receipt.totals.failed > 0 || !matches) {
      if (receipt.totals.failed > 0) {
        for (const row of receipt.results.filter((entry) => entry.status === "fail")) {
          console.error(`FAIL ${row.id}:`, row.errors.join("; "));
        }
      }
      if (!matches) console.error(`Committed receipt ${RECEIPT_PATH} does not match current replay output.`);
      process.exitCode = 1;
    }
  }
}
