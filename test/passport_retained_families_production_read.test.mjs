import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import test from "node:test";

test("retained-family production evidence rejects alternate targets", () => {
  for (const option of ["--site", "--output"]) {
    const result = spawnSync(
      "python3",
      ["tools/capture_passport_retained_families_production_read.py", option, "alternate"],
      { cwd: new URL("..", import.meta.url), encoding: "utf8" },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /unrecognized arguments/);
  }
});

test("retained-family checker validates canonical routes and rejects a substituted detail route", () => {
  const script = `
import copy, urllib.parse
from tools.capture_passport_retained_families_production_read import ORIGIN, SCHEMA, VIEWPORTS, money, validate

fixture = {
    "assertions": [
        {
            "id": "A1",
            "claim": {
                "firematic": {
                    "ctr_ids": ["4561064", "4618449"],
                    "original_amount": 158997.84,
                    "current_amount": 208687.62,
                    "action_amount": 49689.78,
                },
                "tameer": {
                    "base_ctr_id": "4579402",
                    "action_ctr_id": "5372858",
                    "original_amount": 1442820.77,
                    "current_amount": 1779343.45,
                    "action_amount": 26112.93,
                },
            },
            "artifact": {
                "emitted_shards": [
                    {"served_object": "proc:firematic", "source_observation_refs": ["passport:4561064"]},
                    {"served_object": "proc:tameer", "source_observation_refs": ["passport:4579402"]},
                ],
            },
        },
        {
            "id": "A3",
            "claim": {
                "aha": {"ctr_id": "5778239", "current_amount": 46673.32},
                "bhrags": {"ctr_id": "5050251", "paid_amount": 7385672.19, "encumbered_amount": 7385672.52},
            },
            "artifact": {
                "emitted_shards": [
                    {"served_object": "proc:aha", "source_observation_refs": ["passport:5778239"]},
                    {"served_object": "proc:bhrags", "source_observation_refs": ["passport:5050251"]},
                ],
            },
        },
        {
            "id": "A4",
            "claim": {
                "pages_readback": {
                    "path": "docs/evidence/passport-retained-families/production-read.json",
                    "schema": SCHEMA,
                    "result": "pass",
                    "route_count": 4,
                },
            },
        },
    ],
}

def make_read(family, proc_id, values):
    route = f"/procurements/{urllib.parse.quote(proc_id, safe='')}"
    served = {
        key: {
            "ctr_id": ctr_id,
            "shard_field": field,
            "page_label": label,
            "shard_value": amount,
            "rendered_value": money(amount),
        }
        for key, ctr_id, field, label, amount in values
    }
    rendered = {key: val["rendered_value"] for key, val in served.items()}
    return {
        "family": family,
        "procurement_id": proc_id,
        "route": route,
        "url": f"{ORIGIN}{route}",
        "shard": {"path": f"data/{family}.json", "url": f"{ORIGIN}/data/{family}.json", "sha256": "a" * 64},
        "served_values": served,
        "page_html_sha256": "b" * 64,
        "viewports": [
            {
                "name": name,
                "width": width,
                "height": height,
                "http_status": 200,
                "rendered_values": rendered,
                "no_horizontal_overflow": True,
                "screenshot_sha256": "c" * 64,
                "witness_sha256": "d" * 64,
                "result": "pass",
            }
            for name, width, height in VIEWPORTS
        ],
        "result": "pass",
    }

receipt = {
    "schema": SCHEMA,
    "origin": ORIGIN,
    "deployment": {"manifest_url": f"{ORIGIN}/artifact-manifest.json", "revision": "1" * 40},
    "shared_model": {"manifest_url": f"{ORIGIN}/data/shared_procurement_read_model.json"},
    "summary": {"result": "pass", "routes_observed": 4, "viewport_observations": 8},
    "reads": [
        make_read("firematic", "proc:firematic", [
            ("original_amount", "4561064", "award_amount", "Original contract amount", 158997.84),
            ("current_amount", "4561064", "current_amount", "Current contract total", 208687.62),
            ("action_amount", "4618449", "current_amount", "Action amount", 49689.78),
        ]),
        make_read("tameer", "proc:tameer", [
            ("original_amount", "4579402", "award_amount", "Original contract amount", 1442820.77),
            ("current_amount", "4579402", "current_amount", "Current contract total", 1779343.45),
            ("action_amount", "5372858", "current_amount", "Action amount", 26112.93),
        ]),
        make_read("aha", "proc:aha", [
            ("current_amount", "5778239", "current_amount", "Current contract total", 46673.32),
        ]),
        make_read("bhrags", "proc:bhrags", [
            ("paid_amount", "5050251", "paid_amount", "Paid amount", 7385672.19),
            ("encumbered_amount", "5050251", "encumbered_amount", "Encumbered amount", 7385672.52),
        ]),
    ],
}

validate(receipt, fixture)

mutated = copy.deepcopy(receipt)
mutated["reads"][0]["route"] = "/"
mutated["reads"][0]["url"] = f"{ORIGIN}/"
try:
    validate(mutated, fixture)
except AssertionError as error:
    if "canonical production route" not in str(error):
        raise
else:
    raise AssertionError("substituted detail route passed validation")
`;
  execFileSync("python3", ["-c", script], {
    cwd: new URL("..", import.meta.url),
    encoding: "utf8",
  });
});
