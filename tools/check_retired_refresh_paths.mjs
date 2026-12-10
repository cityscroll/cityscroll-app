#!/usr/bin/env node
// Refuse a refresh commit that adds or modifies a path Git no longer publishes.
// Deletions are not an input: the caller filters them out. A shard under a
// retired directory is the same violation as the directory itself.
import { readFileSync } from "node:fs";

import { readR2DatasetRegistry, retiredPathViolations } from "../ops/first-class-refresh/rebuild-committed-read-models.mjs";

const paths = readFileSync(0, "utf8").split("\n").map((line) => line.trim()).filter(Boolean);
const violations = retiredPathViolations(paths, readR2DatasetRegistry());
if (!violations.length) process.exit(0);
for (const violation of violations) {
  console.error(`${violation.path} changes retired path ${violation.retired}; a refresh must not add or modify a dataset Git no longer publishes`);
}
process.exit(1);
