"""Registered datasets the civic job does not build must be named before publish.

The catalog pass exits when a non-committed dataset has no input and no prior
release. Hydrated pins, served registers, release groups, optional refreshes,
and published source acquisitions already supply or defer their datasets. Any
other non-committed dataset whose builder the civic job never runs has to be
listed in CIVIC_UNBUILT_DATASET_IDS, which the catalog pass skips and records.
"""
from __future__ import annotations

import json
import re
import unittest
from pathlib import Path

from cityscroll_dagster import assets

REPO = Path(__file__).resolve().parents[3]
REGISTRY = REPO / "ops/first-class-refresh/r2-data-plane-datasets.json"
CONTRACTS = REPO / "site/data/source_contracts.json"
ASSETS = REPO / "ops/dagster/cityscroll_dagster/assets.py"
REGISTERS = REPO / "tools/hydrate_served_register_release.mjs"


def _pin_dataset_ids() -> set[str]:
    found = set()
    for path in (REPO / "ops/first-class-refresh").glob("*pin*.json"):
        document = json.loads(path.read_text(encoding="utf-8"))
        for row in document.get("datasets") or []:
            if isinstance(row, dict) and row.get("dataset_id"):
                found.add(row["dataset_id"])
    return found


def _supplied_dataset_ids(registry: dict) -> set[str]:
    grouped = {
        member["dataset_id"]
        for group in (registry.get("release_groups") or {}).values()
        for member in group.get("members") or []
    }
    registers = set(re.findall(r'datasetId: "([^"]+)"', REGISTERS.read_text(encoding="utf-8")))
    return grouped | _pin_dataset_ids() | registers | set(assets.OPTIONAL_REFRESH_DATASETS.values()) | {
        "nycha-awarded-contracts-snapshot",
        "oath-trial-calendar",
        "sbs-certified-businesses",
    }


def unbuilt_datasets_missing_from_skip_list(registry: dict, contracts: dict, skip_ids: set[str]) -> set[str]:
    """Non-committed datasets no civic step builds and no skip list names."""
    job = ASSETS.read_text(encoding="utf-8")
    builders = {
        artifact["id"]: artifact.get("owning_builder")
        for artifact in contracts.get("first_class_artifacts") or []
        if artifact.get("owning_builder")
    }
    supplied = _supplied_dataset_ids(registry)
    missing = set()
    for entry in registry.get("datasets") or []:
        if entry.get("git_commit") is not False:
            continue
        dataset_id = entry["dataset_id"]
        builder = builders.get(dataset_id)
        if not builder or builder in job or dataset_id in supplied or dataset_id in skip_ids:
            continue
        missing.add(dataset_id)
    return missing


class CatalogUnbuiltDatasetGuard(unittest.TestCase):
    def setUp(self) -> None:
        self.registry = json.loads(REGISTRY.read_text(encoding="utf-8"))
        self.contracts = json.loads(CONTRACTS.read_text(encoding="utf-8"))
        self.skip_ids = set(assets.CIVIC_UNBUILT_DATASET_IDS) | set(assets.WORKTREE_RETAINED_DATASET_IDS) | set(assets.LAND_LINKED_DATASET_IDS) | {assets.PARCEL_DATASET}

    def test_current_registry_names_every_dataset_the_job_does_not_build(self) -> None:
        self.assertEqual(
            unbuilt_datasets_missing_from_skip_list(self.registry, self.contracts, self.skip_ids),
            set(),
        )

    def test_a_new_unbuilt_dataset_fails_until_the_skip_list_names_it(self) -> None:
        dataset_id = "synthetic-unbuilt-output"
        builder = "tools/build_synthetic_unbuilt_output.mjs"
        registry = json.loads(json.dumps(self.registry))
        registry["datasets"].append({
            "dataset_id": dataset_id,
            "tier": "wave3",
            "git_commit": False,
            "paths": ["site/data/synthetic_unbuilt_output.json"],
        })
        contracts = json.loads(json.dumps(self.contracts))
        contracts["first_class_artifacts"].append({
            "id": dataset_id,
            "owning_builder": builder,
        })
        self.assertNotIn(builder, ASSETS.read_text(encoding="utf-8"))
        self.assertEqual(
            unbuilt_datasets_missing_from_skip_list(registry, contracts, self.skip_ids),
            {dataset_id},
        )
        self.assertEqual(
            unbuilt_datasets_missing_from_skip_list(registry, contracts, self.skip_ids | {dataset_id}),
            set(),
        )


if __name__ == "__main__":
    unittest.main()
