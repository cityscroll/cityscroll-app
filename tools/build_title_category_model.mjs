#!/usr/bin/env node
/**
 * Train and verify the compact PASSPort title-to-category word-count model
 * used to publish confident estimated categories on uncategorized open notices.
 *
 *   node tools/build_title_category_model.mjs --rfx <rfxData.js> [--site-dir site]
 *   node tools/build_title_category_model.mjs --check [--site-dir site]
 *
 * Word counting, category indexing, and posting serialization run in SQLite so
 * the build stays deterministic and bounded. Produces:
 *   - site/data/city_wording/title_category_model.json
 *   - site/data/city_wording/title_category_receipt.json
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { parseRfxDump } from "../worker/src/lib/passport_parse.mjs";
import {
  passportCommodityCategoryIndex,
  passportRfxCommodityCategory,
} from "../worker/src/lib/passport_commodity_category.mjs";
import {
  DEFAULT_ALPHA,
  DEFAULT_CONFIDENCE_THRESHOLD,
  DEFAULT_MIN_DF,
  DEFAULT_PRIOR_POWER,
  TITLE_CATEGORY_MODEL_SCHEMA,
  TITLE_CATEGORY_RECEIPT_SCHEMA,
  attachEstimatedCategories,
  estimateCategoryFromTitle,
  tokenizeTitle,
} from "./lib/title_category.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SPLIT_RULE = "sha256(rfp_id || epin) mod 5 == 0 -> held_out (20%), else train (80%)";
const MIN_HELD_OUT_CONFIDENT_ACCURACY = 0.80;
const MIN_OPEN_COVERED_SHARE = 0.60;

function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function isHeldOutId(id) {
  const prefix = sha256Hex(String(id || "")).slice(0, 8);
  return (parseInt(prefix, 16) % 5) === 0;
}

function parseSlashDateIso(value) {
  const text = String(value || "").trim();
  if (text.length >= 10 && text[4] === "-" && text[7] === "-") return text.slice(0, 10);
  const first = text.split(/[ T]/)[0];
  const parts = first.split("/");
  if (parts.length !== 3) return null;
  const year = parts[2];
  if (year.length !== 4) return null;
  return `${year}-${parts[0].padStart(2, "0")}-${parts[1].padStart(2, "0")}`;
}

function insertTokensForRow(tokenInsert, code, tokens) {
  for (let i = 0; i < tokens.length; i += 1) {
    tokenInsert.run(tokens[i], code);
  }
}

function seedMatchedEpins(db, openDoc) {
  const insert = db.prepare("INSERT OR IGNORE INTO matched_epin (epin) VALUES (?)");
  const notices = openDoc?.notices || [];
  for (let i = 0; i < notices.length; i += 1) {
    const notice = notices[i];
    if (notice?.main_commodity_category?.status === "matched" && notice?.main_commodity_category?.join?.epin) {
      insert.run(String(notice.main_commodity_category.join.epin).trim().toUpperCase());
    }
  }
}

function ingestOneRfxRow(row, index, ctx) {
  const resolved = passportRfxCommodityCategory(row, ctx.categoryIndex);
  if (resolved.status !== "matched") return;
  const title = String(row.procurement_name || "").trim();
  if (!title) return;

  const releaseDay = parseSlashDateIso(row.release_date);
  if (releaseDay && releaseDay <= ctx.openAsOf && releaseDay > ctx.newestRelease) {
    ctx.newestRelease = releaseDay;
  }
  const dueDay = parseSlashDateIso(row.due_date);
  const epinKey = String(row.epin_norm || row.epin || "").trim().toUpperCase();
  if (String(row.rfx_status || "").toLowerCase() === "released" && dueDay && dueDay > ctx.openAsOf) {
    const joined = epinKey ? ctx.checkMatchedEpin.get(epinKey) : null;
    if (!joined) ctx.openPassportExactCount += 1;
  }

  const rowId = String(row.rfp_id || row.epin || index);
  if (isHeldOutId(rowId)) {
    ctx.heldOutDocs.push({ id: rowId, title, code: resolved.code, label: resolved.label });
    return;
  }
  const tokens = tokenizeTitle(title);
  ctx.docInsert.run(resolved.code, resolved.label, tokens.length);
  insertTokensForRow(ctx.tokenInsert, resolved.code, tokens);
}

function evaluateHeldOut(heldOutDocs, model, threshold) {
  let overallCorrect = 0;
  let confidentCount = 0;
  let confidentCorrect = 0;
  for (let i = 0; i < heldOutDocs.length; i += 1) {
    const doc = heldOutDocs[i];
    const pred = estimateCategoryFromTitle(doc.title, model, { enforceThreshold: false });
    if (!pred) continue;
    if (pred.code === doc.code) overallCorrect += 1;
    if (pred.confidence >= threshold) {
      confidentCount += 1;
      if (pred.code === doc.code) confidentCorrect += 1;
    }
  }
  const evaluated = heldOutDocs.length;
  return {
    evaluated,
    overall_top1_correct: overallCorrect,
    overall_top1_accuracy: evaluated > 0 ? Math.round((10_000 * overallCorrect) / evaluated) / 10_000 : 0,
    confident_count: confidentCount,
    confident_share: evaluated > 0 ? Math.round((10_000 * confidentCount) / evaluated) / 10_000 : 0,
    confident_top1_correct: confidentCorrect,
    confident_top1_accuracy: confidentCount > 0 ? Math.round((10_000 * confidentCorrect) / confidentCount) / 10_000 : 0,
  };
}

function buildModelFromRfxRows(rows, {
  alpha = DEFAULT_ALPHA,
  priorPower = DEFAULT_PRIOR_POWER,
  minDf = DEFAULT_MIN_DF,
  threshold = DEFAULT_CONFIDENCE_THRESHOLD,
  openDoc = null,
} = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE matched_epin (epin TEXT PRIMARY KEY);
    CREATE TABLE train_doc (code TEXT, label TEXT, token_count INTEGER);
    CREATE TABLE train_tok (token TEXT, code TEXT);
    CREATE TABLE cat_summary (idx INTEGER PRIMARY KEY, code TEXT UNIQUE, label TEXT, doc_count INTEGER, token_count INTEGER);
  `);
  seedMatchedEpins(db, openDoc);

  const openAsOf = openDoc?.open_as_of || "2026-12-22";
  const ctx = {
    categoryIndex: passportCommodityCategoryIndex(),
    openAsOf,
    newestRelease: "",
    openPassportExactCount: 0,
    heldOutDocs: [],
    checkMatchedEpin: db.prepare("SELECT 1 FROM matched_epin WHERE epin = ?"),
    docInsert: db.prepare("INSERT INTO train_doc (code, label, token_count) VALUES (?, ?, ?)"),
    tokenInsert: db.prepare("INSERT INTO train_tok (token, code) VALUES (?, ?)"),
  };
  for (let i = 0; i < rows.length; i += 1) {
    ingestOneRfxRow(rows[i], i, ctx);
  }

  db.exec(`
    INSERT INTO cat_summary (idx, code, label, doc_count, token_count)
    SELECT ROW_NUMBER() OVER (ORDER BY code) - 1, code, MIN(label), COUNT(*), SUM(token_count)
    FROM train_doc
    GROUP BY code
    ORDER BY code
  `);

  const catRows = db.prepare("SELECT idx, code, label, doc_count, token_count FROM cat_summary ORDER BY idx").all();
  const trainCount = db.prepare("SELECT COUNT(*) AS n FROM train_doc").get().n;
  const vocabSize = db.prepare(`
    SELECT COUNT(*) AS n FROM (SELECT token FROM train_tok GROUP BY token HAVING COUNT(*) >= ?)
  `).get(minDf).n;
  const catCount = catRows.length;
  const logAlpha = Math.log(alpha);

  const categories = [];
  for (let i = 0; i < catRows.length; i += 1) {
    const r = catRows[i];
    const logPrior = priorPower * Math.log((r.doc_count + 0.5) / (trainCount + 0.5 * catCount));
    const logDenom = Math.log(r.token_count + alpha * vocabSize);
    categories.push([
      r.code,
      r.label,
      Math.round(10_000 * logPrior) / 10_000,
      Math.round(10_000 * logDenom) / 10_000,
    ]);
  }

  const postingsJsonRow = db.prepare(`
    WITH vocab AS (
      SELECT token FROM train_tok GROUP BY token HAVING COUNT(*) >= ?
    ),
    counts AS (
      SELECT t.token AS token, c.idx AS idx, COUNT(*) AS cnt
      FROM train_tok t
      INNER JOIN vocab v ON v.token = t.token
      INNER JOIN cat_summary c ON c.code = t.code
      GROUP BY t.token, c.idx
    ),
    per_token AS (
      SELECT token,
        json_quote(token) || ':[' || group_concat(idx || ',' || cnt, ',') || ']' AS entry
      FROM (SELECT token, idx, cnt FROM counts ORDER BY token, idx)
      GROUP BY token
      ORDER BY token
    )
    SELECT '{' || COALESCE(group_concat(entry, ','), '') || '}' AS payload FROM per_token
  `).get(minDf);

  const postings = JSON.parse(postingsJsonRow.payload);
  db.close();

  const model = {
    schema: TITLE_CATEGORY_MODEL_SCHEMA,
    model_version: "passport-nb-v1",
    generated_at: ctx.newestRelease || openAsOf,
    alpha,
    log_alpha: Math.round(10_000 * logAlpha) / 10_000,
    prior_power: priorPower,
    min_df: minDf,
    confidence_threshold: threshold,
    train_rows: trainCount,
    vocab_size: vocabSize,
    category_count: catCount,
    categories,
    postings,
  };

  const heldOut = evaluateHeldOut(ctx.heldOutDocs, model, threshold);
  const openCr = attachEstimatedCategories(openDoc?.notices || [], model).summary;
  const passportOpenCount = ctx.openPassportExactCount;
  const combinedTotal = openCr.total + passportOpenCount;
  const combinedCovered = openCr.covered + passportOpenCount;
  const combinedShare = combinedTotal > 0 ? Math.round((10_000 * combinedCovered) / combinedTotal) / 10_000 : 0;

  const modelText = `${JSON.stringify(model)}\n`;
  const receipt = {
    schema: TITLE_CATEGORY_RECEIPT_SCHEMA,
    generated_at: model.generated_at,
    source_rfx_as_of: ctx.newestRelease || openAsOf,
    open_solicitations_as_of: openAsOf,
    model_path: "site/data/city_wording/title_category_model.json",
    model_sha256: sha256Hex(modelText),
    model_bytes: Buffer.byteLength(modelText, "utf8"),
    split: {
      rule: SPLIT_RULE,
      held_out_ratio_target: 0.2,
    },
    threshold,
    hyperparameters: {
      alpha,
      prior_power: priorPower,
      min_df: minDf,
    },
    counts: {
      source_rfx_rows: rows.length,
      total_labeled: trainCount + heldOut.evaluated,
      train: trainCount,
      held_out: heldOut.evaluated,
      categories: catCount,
      vocab_size: vocabSize,
    },
    held_out: heldOut,
    open_coverage: {
      city_record: openCr,
      combined: {
        total: combinedTotal,
        passport_open_exact: passportOpenCount,
        city_record_exact: openCr.exact_matched,
        city_record_estimated: openCr.estimated,
        covered: combinedCovered,
        uncategorized: combinedTotal - combinedCovered,
        covered_share: combinedShare,
      },
    },
  };

  return { model, modelText, receipt };
}

function checkPublication(siteDir) {
  const dir = join(siteDir, "data/city_wording");
  const modelText = readFileSync(join(dir, "title_category_model.json"), "utf8");
  const model = JSON.parse(modelText);
  const receipt = JSON.parse(readFileSync(join(dir, "title_category_receipt.json"), "utf8"));
  if (model.schema !== TITLE_CATEGORY_MODEL_SCHEMA) {
    throw new Error(`unexpected model schema: ${model.schema}`);
  }
  if (receipt.schema !== TITLE_CATEGORY_RECEIPT_SCHEMA) {
    throw new Error(`unexpected receipt schema: ${receipt.schema}`);
  }
  const actualSha = sha256Hex(modelText);
  if (actualSha !== receipt.model_sha256) {
    throw new Error(`model_sha256 mismatch: expected ${receipt.model_sha256}, got ${actualSha}`);
  }
  if (receipt.held_out.confident_top1_accuracy < MIN_HELD_OUT_CONFIDENT_ACCURACY) {
    throw new Error(`held-out confident accuracy ${receipt.held_out.confident_top1_accuracy} < ${MIN_HELD_OUT_CONFIDENT_ACCURACY}`);
  }
  if (receipt.open_coverage.city_record.covered_share < MIN_OPEN_COVERED_SHARE) {
    throw new Error(`open City Record covered share ${receipt.open_coverage.city_record.covered_share} < ${MIN_OPEN_COVERED_SHARE}`);
  }
  if (receipt.open_coverage.combined.covered_share < MIN_OPEN_COVERED_SHARE) {
    throw new Error(`combined open covered share ${receipt.open_coverage.combined.covered_share} < ${MIN_OPEN_COVERED_SHARE}`);
  }
  return receipt;
}

function parseArgs(argv) {
  const out = { check: false, siteDir: join(ROOT, "site"), rfx: null };
  for (let i = 2; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--check") out.check = true;
    else if (token === "--site-dir") out.siteDir = resolve(argv[++i] || "");
    else if (token === "--rfx") out.rfx = resolve(argv[++i] || "");
    else throw new Error(`unknown argument ${token}`);
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv);
  if (args.check) {
    const receipt = checkPublication(args.siteDir);
    console.log(
      `title category model ok (held-out confident top-1 ${(receipt.held_out.confident_top1_accuracy * 100).toFixed(1)}%, `
      + `open CR coverage ${(receipt.open_coverage.city_record.covered_share * 100).toFixed(1)}%, `
      + `combined ${(receipt.open_coverage.combined.covered_share * 100).toFixed(1)}%)`,
    );
    return;
  }
  if (!args.rfx) throw new Error("--rfx is required to build");
  const rfxRows = parseRfxDump(readFileSync(args.rfx, "utf8"));
  const openDoc = JSON.parse(readFileSync(join(args.siteDir, "data/money_open_solicitations.json"), "utf8"));
  const built = buildModelFromRfxRows(rfxRows, { openDoc });
  if (built.receipt.held_out.confident_top1_accuracy < MIN_HELD_OUT_CONFIDENT_ACCURACY) {
    throw new Error(`held-out confident top-1 ${built.receipt.held_out.confident_top1_accuracy} < ${MIN_HELD_OUT_CONFIDENT_ACCURACY}`);
  }
  if (built.receipt.open_coverage.city_record.covered_share < MIN_OPEN_COVERED_SHARE) {
    throw new Error(`open CR covered share ${built.receipt.open_coverage.city_record.covered_share} < ${MIN_OPEN_COVERED_SHARE}`);
  }
  const outDir = join(args.siteDir, "data/city_wording");
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "title_category_model.json"), built.modelText);
  writeFileSync(join(outDir, "title_category_receipt.json"), `${JSON.stringify(built.receipt, null, 2)}\n`);
  console.log(
    `wrote title_category_model.json (${built.receipt.model_bytes} bytes, `
    + `held-out confident top-1 ${(built.receipt.held_out.confident_top1_accuracy * 100).toFixed(1)}%, `
    + `open CR coverage ${(built.receipt.open_coverage.city_record.covered_share * 100).toFixed(1)}%, `
    + `combined ${(built.receipt.open_coverage.combined.covered_share * 100).toFixed(1)}%)`,
  );
}

export { buildModelFromRfxRows, checkPublication };

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
