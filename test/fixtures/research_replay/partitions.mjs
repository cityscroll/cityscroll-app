/**
 * Derive the replay fixture's partition files. The project partition is
 * derived from the pinned extract of published request-to-project links shared
 * with the connections replay; the procurement cohort partitions come from the
 * synthetic rows in procurement_cohort.json. Each row carries only public
 * fields, one JSON object per line, in row_id order.
 */
import { readFileSync } from "node:fs";

const read = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
export const PINNED_LINKS_REL = "test/fixtures/research_connections/request_project_links.pinned.json";
export const COHORT_REL = "test/fixtures/research_replay/procurement_cohort.json";
export const DATASETS_REL = "test/fixtures/research_replay/datasets.json";
export const pinnedLinksText = () => read("../research_connections/request_project_links.pinned.json");
export const cohortText = () => read("./procurement_cohort.json");
export const datasetsText = () => read("./datasets.json");

const line = (rows) => rows
  .sort((a, b) => a.row_id.localeCompare(b.row_id))
  .map((row) => JSON.stringify(row))
  .join("\n") + "\n";

/** Request-to-project relations in both directions, dated by first publication. */
export function projectLinkRows(pinned = JSON.parse(pinnedLinksText())) {
  const rows = [];
  for (const relation of pinned.relations) {
    const request = `request:${relation.request.tracking_code}`;
    const project = `project:${relation.evidence.project_code}`;
    const published = relation.evidence.passages.map((passage) => passage.publication_date).sort()[0];
    const base = {
      effective_from: published,
      effective_to: null,
      known_from: pinned.reviewed_on,
      signal_state: "admitted",
      relation_family: "request_names_project",
      request_id: request,
      project_id: project,
      board_id: relation.request.board_id,
      agency_id: relation.request.responsible_agency.agency_id,
      fiscal_year: String(relation.request.fiscal_year),
    };
    rows.push({ row_id: `${relation.request.tracking_code}-out`, direction: "out", entity_id: request, counterpart_id: project, ...base });
    rows.push({ row_id: `${relation.request.tracking_code}-in`, direction: "in", entity_id: project, counterpart_id: request, ...base });
  }
  return rows;
}

/** Every partition text keyed by partition id; the newer release adds one late row. */
export function partitionTexts() {
  const cohort = JSON.parse(cohortText());
  const first = cohort.rows.filter((row) => row.partition === "a");
  const second = cohort.rows.filter((row) => row.partition === "b");
  const strip = (rows) => rows.map(({ partition, ...row }) => row);
  return {
    "request-project-links-0": line(projectLinkRows()),
    "procurement-class-awards-a": line(strip(first)),
    "procurement-class-awards-b": line(strip(second)),
    "procurement-class-awards-b2": line(strip([...second, ...cohort.late_rows])),
  };
}
