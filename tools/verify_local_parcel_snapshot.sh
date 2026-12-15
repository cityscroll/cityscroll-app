#!/usr/bin/env bash
set -eu

parcel_dir="site/data/parcel-geography"
registry="ops/first-class-refresh/r2-data-plane-datasets.json"

if [[ -e "$parcel_dir" || -L "$parcel_dir" ]]; then
  node tools/build_citywide_parcel_points.mjs --check
  node tools/build_parcel_memberships.mjs --check
  exit 0
fi

node -e '
  const { readFileSync } = require("node:fs");
  const registry = JSON.parse(readFileSync(process.argv[1], "utf8"));
  if (!Array.isArray(registry.datasets)) throw new Error("dataset registry must contain a datasets array");
  const parcel = registry.datasets.filter(dataset => dataset.dataset_id === "parcel-geography");
  if (parcel.length !== 1) throw new Error("dataset registry must contain exactly one parcel-geography entry");
  if (typeof parcel[0].git_commit !== "boolean") throw new Error("parcel-geography git_commit must be boolean");
  if (parcel[0].git_commit !== false) throw new Error("absent parcel geography must be explicitly retired from Git");
' "$registry"

echo "ok parcel geography retired to R2 (git_commit=false), no local snapshot"
