import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { vendorPaymentsDataPlane } from "./vendor_payments_fixture.mjs";

// Whole published records for ten capital budgets, as read December 29, 2026.
export const CAPITAL_PROJECTS_SLICE = JSON.parse(readFileSync(new URL("./fixtures/capital_projects_slice.json", import.meta.url), "utf8"));
const shardOf = (slug) => createHash("sha256").update(slug).digest("hex").slice(0, 2);

/** The published files that hold the slice, by path under `data/`. */
export function capitalProjectFiles() {
  const { header, names, rows, projects } = CAPITAL_PROJECTS_SLICE;
  const built = { build_commit: "c".repeat(40) };
  const shards = Object.groupBy(Object.entries(projects), ([slug]) => shardOf(slug));
  return {
    "capital-project-history/index.json": { schema: "cityscroll.capital_project_history_index.v1" },
    "capital-project-history/names.json": { ...names, ...built, projects: rows },
    ...Object.fromEntries(Object.entries(shards).map(([id, held]) => [`capital-project-history/shards/${id}.json`, { ...header, ...built, projects: Object.fromEntries(held) }])),
  };
}

export const capitalProjectsDataPlane = ({ published = true } = {}) => (
  vendorPaymentsDataPlane({ payments: false, files: published ? capitalProjectFiles() : {} })
);
