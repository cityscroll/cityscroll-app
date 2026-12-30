#!/usr/bin/env node
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderCivicDocumentMast } from "../site/civic_document_chrome.mjs";
import { buildDistrictDigestView, buildMonitorPackView, buildParcelBiographyView, districtDigestPath, monitorPackPath, parcelPath, renderComposedObjectDocument } from "../site/composed_object_documents.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SITE = join(ROOT, "site");
const registry = JSON.parse(readFileSync(join(SITE, "data/watch_templates.json"), "utf8"));
const digests = JSON.parse(readFileSync(join(SITE, "data/district_weekly_digests.json"), "utf8"));
const crossDomainPath = join(SITE, "data/property_cross_domain_lookup.json");
const taxLienPath = join(SITE, "data/tax_lien_sale_bbl.json");
const cofoPath = join(SITE, "data/dob_cofo_lookup.json");
const hasParcelInputs = existsSync(crossDomainPath) && existsSync(taxLienPath) && existsSync(cofoPath);
const crossDomain = hasParcelInputs ? JSON.parse(readFileSync(crossDomainPath, "utf8")) : null;
const taxLien = hasParcelInputs ? JSON.parse(readFileSync(taxLienPath, "utf8")) : null;
const cofo = hasParcelInputs ? JSON.parse(readFileSync(cofoPath, "utf8")) : null;
const propertyObservations = existsSync(join(SITE, "data/property_domain_observations.json"))
  ? JSON.parse(readFileSync(join(SITE, "data/property_domain_observations.json"), "utf8"))
  : null;
const landPlaceMembership = existsSync(join(SITE, "data/land_place_membership.json"))
  ? JSON.parse(readFileSync(join(SITE, "data/land_place_membership.json"), "utf8"))
  : null;

function refreshRetainedParcelMast(html) {
  return html.replace(
    /<header class="document-mast[^"]*">[\s\S]*?<\/header>/,
    renderCivicDocumentMast({ current: "browse", surfaceClass: "civic-object-mast" }),
  );
}

export function composedObjectDocumentOutputs() {
  const outputs = [];
  for (const template of registry.templates || []) {
    const view = buildMonitorPackView(registry, template.id);
    outputs.push([join(SITE, monitorPackPath(template.id), "index.html"), renderComposedObjectDocument(view)]);
  }
  for (let district = 1; district <= 51; district += 1) {
    const view = buildDistrictDigestView(digests, String(district));
    outputs.push([join(SITE, districtDigestPath(district), "index.html"), renderComposedObjectDocument(view)]);
  }
  const builtParcels = new Set();
  if (hasParcelInputs) {
    for (const bbl of Object.keys(crossDomain.by_bbl || {}).sort()) {
      const view = buildParcelBiographyView({ bbl, crossDomain, taxLien, cofo, propertyObservations, landPlaceMembership });
      if (view) {
        const path = join(SITE, parcelPath(bbl), "index.html");
        builtParcels.add(path);
        outputs.push([path, renderComposedObjectDocument(view)]);
      }
    }
  }
  const parcelsDir = join(SITE, "parcels");
  if (existsSync(parcelsDir)) {
    for (const entry of readdirSync(parcelsDir).sort()) {
      if (!/^\d{10}$/.test(entry)) continue;
      const path = join(parcelsDir, entry, "index.html");
      if (builtParcels.has(path) || !existsSync(path)) continue;
      outputs.push([path, refreshRetainedParcelMast(readFileSync(path, "utf8"))]);
    }
  }
  return outputs;
}

const check = process.argv.includes("--check");
let stale = 0;
for (const [path, content] of composedObjectDocumentOutputs()) {
  if (!existsSync(path) || readFileSync(path, "utf8") !== content) {
    stale += 1;
    if (!check) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); }
  }
}
if (check && stale) { console.error(`${stale} composed object document artifact(s) are stale`); process.exit(1); }
console.log(`${check ? "Composed object documents are current" : "Composed object documents built"} (${composedObjectDocumentOutputs().length})`);
