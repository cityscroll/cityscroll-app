/**
 * Render whole Browse documents from the synthetic relation release, one per
 * query string given as an argument, and print them as a JSON object. The
 * release goes through the build tool, the payload through buildBrowseDocument.
 */
import { readFileSync } from "node:fs";
import { buildBrowseDocument } from "../../../site/primary_document_view.mjs";
import { emptyRelationReadState, refreshRelationReads } from "../../../site/relations_reads.mjs";
import { attachBrowseRelations } from "../../../tools/build_relations_reads.mjs";

const cases = JSON.parse(readFileSync(new URL("./cases.json", import.meta.url), "utf8"));
const shell = readFileSync(new URL("../../../site/index.html", import.meta.url), "utf8");
const { state } = refreshRelationReads(emptyRelationReadState(), cases);
const records = cases.payload.notices.map((row) => row.request_id);
const attached = attachBrowseRelations(cases.payload, state, { records });

// `unverified` is the same page when the release was not admitted.
const render = (query) => {
  const params = new URLSearchParams(query);
  const payload = params.get("payload") === "unverified" ? cases.payload : attached;
  params.delete("payload");
  return buildBrowseDocument(shell, "contracts", payload, params, { route: "/browse/contracts/" });
};

process.stdout.write(JSON.stringify(Object.fromEntries(process.argv.slice(2).map((query) => [query, render(query)]))));
