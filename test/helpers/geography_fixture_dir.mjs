import { existsSync } from "node:fs";
import path from "node:path";

export function resolveGeographyDir(root, datasetDirName) {
  const liveDir = path.join(root, "site", "data", datasetDirName);
  if (existsSync(path.join(liveDir, "manifest.json"))) return liveDir;
  return path.join(root, "test", "fixtures", "geography", datasetDirName);
}

export function resolveGeographyRelDir(root, datasetDirName) {
  const liveDir = path.join(root, "site", "data", datasetDirName);
  if (existsSync(path.join(liveDir, "manifest.json"))) return `site/data/${datasetDirName}`;
  return `test/fixtures/geography/${datasetDirName}`;
}
