// Renders the Procurement and Notice documents the lifecycle spine check serves.
// Usage: node lifecycle_spine_pages.mjs <output-dir>
// Pages: procurement.html (the audited contract, from the committed read model),
// discrepancy.html (a synthetic contract whose sources state different figures)
// and notice.html (the same contract's notice document).

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { renderProcurementDocument } from "../../../site/procurement_document.mjs";
import { renderEdgeNotice } from "../../../site/pages_edge.mjs";
import { renderCivicDocumentAssets } from "../../../site/civic_document_chrome.mjs";
import { buildProcurementLifecycleSpine } from "../../../site/procurement_lifecycle_spine.mjs";
import { buildSharedProcurementReadModel } from "../../../site/shared_procurement_read_model.mjs";

const ROOT = resolve(fileURLToPath(new URL("../../../", import.meta.url)));
const AUDITED = "procurement:contract:CT102520258802328";
const out = process.argv[2];
if (!out) throw new Error("output directory required");
mkdirSync(out, { recursive: true });

function committedObject(id) {
  const manifest = JSON.parse(readFileSync(join(ROOT, "site/data/shared_procurement_read_model.json"), "utf8"));
  const path = manifest.procurement_shard_by_id[id];
  const shard = JSON.parse(readFileSync(join(ROOT, "site/data", path), "utf8"));
  const object = shard.rows.find((row) => row.procurement_id === id);
  return { object, observations: shard.observations, generatedAt: manifest.generated_at };
}

const { object, observations } = committedObject(AUDITED);
writeFileSync(join(out, "procurement.html"), renderProcurementDocument(object, observations, { today: "2026-12-01" }));

// A contract whose award notice and registration state different original amounts.
const at = "2026-11-30T19:00:00.000Z";
const records = [
  { source_system: "city_record", source_system_id: "20990101001", ingested_at: at, content_hash: "n",
    normalized_snapshot: JSON.stringify({ request_id: "20990101001", start_date: "2099-01-01", agency_name: "Parks and Recreation",
      type_of_notice_description: "Award", short_title: "Playground resurfacing", pin: "84099P0001001",
      contract_amount: "9806250", vendor_name: "EXAMPLE SURFACING LLC" }), raw_snapshot: "{}" },
  { source_system: "passport_public_contracts", source_system_id: "contract:84099P0001001:1", ingested_at: at, content_hash: "p",
    normalized_snapshot: JSON.stringify({ ctr_id: "1", epin: "84099P0001001", epin_norm: "84099P0001001",
      contract_id: "CT1-840-20998800001", agency: "PARKS AND RECREATION", vendor: "EXAMPLE SURFACING LLC",
      status: "Registered", award_amount: 5000000, registration_date: "2099-01-10" }), raw_snapshot: "{}" },
];
const model = buildSharedProcurementReadModel({ generatedAt: at, sourceRecords: records });
const synthetic = model.rows[0];
writeFileSync(join(out, "discrepancy.html"), renderProcurementDocument(synthetic, model.observations, { today: "2026-12-01" }));
writeFileSync(join(out, "discrepancy.json"), JSON.stringify({
  procurement_id: synthetic.procurement_id,
  stages: synthetic.lifecycle_stages.map((stage) => [stage.stage, stage.status]),
}));

// The audited contract's notice document, with its spine carried in the record response.
const spine = buildProcurementLifecycleSpine(object, observations);
const cityRecord = observations.find((entry) => entry.source_system === "city_record" && object.source_observation_refs.includes(entry.source_observation_ref));
const row = { ...cityRecord.snapshot, section_name: "Procurement" };
const noticeId = cityRecord.snapshot.request_id;
const subjectsLookup = { schema: "cityscroll.notice_procurement_subjects.v1", by_notice: { [noticeId]: [{
  procurement_id: AUDITED, href: `/procurements/${encodeURIComponent(AUDITED)}`, relation_basis: "compatibility.city_record_notice_hrefs" }] } };
const body = renderEdgeNotice(row, noticeId, null, null, {
  titleElement: "h1", subjectsLookup,
  lifecycle: { procurement_id: AUDITED, lifecycle_stages: spine.lifecycle_stages, value_delta: spine.value_delta },
});
writeFileSync(join(out, "notice.html"), `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Notice</title>${renderCivicDocumentAssets("/")}</head><body class="notice-route"><main id="main" class="node-document"><div id="noticeview">${body}</div></main></body></html>`);
console.log(JSON.stringify({ audited: AUDITED, notice: noticeId, stages: spine.lifecycle_stages.map((stage) => stage.status) }));
