import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");

/** True when the data-plane registry has stopped committing this dataset to Git. */
export function isDatasetGitRetired(datasetId, root = ROOT) {
  const registryPath = join(root, "ops/first-class-refresh/r2-data-plane-datasets.json");
  if (!existsSync(registryPath)) return false;
  const registry = JSON.parse(readFileSync(registryPath, "utf8"));
  return registry.datasets.some((entry) => entry.dataset_id === datasetId && entry.git_commit === false);
}
