#!/usr/bin/env node
// Validates a Cloudflare Pages _routes.json with the rules wrangler applies at deploy time
// (read from wrangler 4.175.0's pages routes validation; the deploy pins 4.110.0, which
// rejected #3900 with the same message), so a bad route table fails in PR CI instead of
// at `wrangler pages deploy` on main. On 24 Dec 2026, #3900 added "/meetings/" beside
// "/meetings/*" and every website deploy failed with "Overlapping rules found".
//
// Rules, as wrangler checks them:
//   - at least one include rule;
//   - at most 100 include + exclude rules combined;
//   - every rule at most 100 characters and starting with "/";
//   - within include, and separately within exclude, no rule ending in "/*" may be a prefix
//     (minus the "*") of any other rule in the same list.
//
// Usage: node tools/check_pages_routes.mjs [path ...]   (default: site/_routes.json)

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const MAX_RULES = 100;
export const MAX_RULE_LENGTH = 100;

// [rule, prefix] for each prefix of the rule that ends in "/", the only shape a splat prefix (a
// splat minus "*") can have. A splat is cut to its text before "/*", so it never yields its own prefix.
function slashPrefixCandidates(rule) {
  const subject = rule.endsWith("/*") ? rule.slice(0, -2) : rule;
  const candidates = [];
  let slash = subject.indexOf("/");
  while (slash !== -1) {
    candidates.push([rule, subject.slice(0, slash + 1)]);
    slash = subject.indexOf("/", slash + 1);
  }
  return candidates;
}

// Same answer as wrangler's check without comparing every pair of rules: a rule overlaps a splat when
// one of its slash-ending prefixes is that splat's prefix. A splat therefore overlaps only another,
// shorter splat, and identical copies do not count, as in wrangler. Returns [splat, rule] pairs.
export function overlappingRules(routes) {
  const rules = [...new Set(routes)];
  const splatPrefixes = new Set(rules.filter((rule) => rule.endsWith("/*")).map((rule) => rule.slice(0, -1)));
  return rules
    .flatMap(slashPrefixCandidates)
    .filter(([, prefix]) => splatPrefixes.has(prefix))
    .map(([rule, prefix]) => [`${prefix}*`, rule]);
}

export function routesProblems(spec) {
  if (!spec || typeof spec !== "object" || !Array.isArray(spec.include) || !Array.isArray(spec.exclude)) {
    return ["must be an object with include and exclude arrays (version, include, exclude)"];
  }
  const problems = [];
  const all = [...spec.include, ...spec.exclude];
  if (spec.include.length === 0) problems.push("needs at least one include rule");
  if (all.length > MAX_RULES) problems.push(`has ${all.length} rules; the limit is ${MAX_RULES} include and exclude rules combined`);
  for (const rule of all) {
    if (typeof rule !== "string") { problems.push(`rule ${JSON.stringify(rule)} is not a string`); continue; }
    if (rule.length > MAX_RULE_LENGTH) problems.push(`rule ${rule} is longer than ${MAX_RULE_LENGTH} characters`);
    if (!rule.startsWith("/")) problems.push(`rule ${rule} does not start with "/"`);
  }
  for (const list of ["include", "exclude"]) {
    for (const [splat, other] of overlappingRules(spec[list].filter((r) => typeof r === "string"))) {
      problems.push(`${list}: "${other}" overlaps "${splat}" (a rule ending in "/*" must not overlap any other rule)`);
    }
  }
  return problems;
}

function main(paths) {
  let failed = false;
  for (const path of paths.length ? paths : ["site/_routes.json"]) {
    let spec;
    try {
      spec = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      console.error(`${path}: cannot read: ${error.message}`);
      failed = true;
      continue;
    }
    const problems = routesProblems(spec);
    if (problems.length) {
      failed = true;
      for (const problem of problems) console.error(`${path}: ${problem}`);
    } else {
      console.log(`${path}: OK (${spec.include.length} include, ${spec.exclude.length} exclude)`);
    }
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}
