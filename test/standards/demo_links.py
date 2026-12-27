#!/usr/bin/env python3
"""Fail fast when the public demo-link manifest does not match its documented schema."""

from __future__ import annotations

import json
import re
from datetime import date
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
SITE_ROOT = ROOT / "site"
MANIFEST_PATH = SITE_ROOT / "demo" / "demo-links.json"
SCHEMA_PATH = SITE_ROOT / "demo" / "demo-links.schema.json"
ID_PATTERN = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")


def require(condition: bool, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def validate_locator(locator: object, path: str) -> None:
    require(isinstance(locator, dict), f"{path} must be an object")
    require(set(locator) <= {"selector", "text"}, f"{path} has unknown fields")
    require(isinstance(locator.get("selector"), str) and locator["selector"], f"{path}.selector is required")
    if "text" in locator:
        require(isinstance(locator["text"], str) and locator["text"], f"{path}.text must be non-empty")


def validate_state(state: object, path: str) -> None:
    require(isinstance(state, dict), f"{path} must be an object")
    require(set(state) <= {"selector", "property", "attribute", "equals"}, f"{path} has unknown fields")
    require(isinstance(state.get("selector"), str) and state["selector"], f"{path}.selector is required")
    require(("property" in state) != ("attribute" in state), f"{path} needs exactly one property or attribute")
    if "property" in state:
        require(state["property"] in {"value", "open", "checked"}, f"{path}.property is not supported")
    if "attribute" in state:
        require(isinstance(state["attribute"], str) and state["attribute"], f"{path}.attribute is required")
    require(isinstance(state.get("equals"), (str, bool)), f"{path}.equals must be a string or boolean")


def validate_entry(entry: object, index: int) -> None:
    path = f"entries[{index}]"
    require(isinstance(entry, dict), f"{path} must be an object")
    allowed_fields = {
        "id", "url", "feature", "description", "expectations",
        "localOnly", "postDeployOnly", "productionOnly",
    }  # source: site/demo/demo-links.schema.json
    require(set(entry) <= allowed_fields, f"{path} has unknown fields")
    require(
        {"id", "url", "feature", "description", "expectations"} <= set(entry),
        f"{path} is missing required fields",
    )
    if "localOnly" in entry:
        require(isinstance(entry["localOnly"], bool), f"{path}.localOnly must be a boolean")
    if "postDeployOnly" in entry:
        require(isinstance(entry["postDeployOnly"], bool), f"{path}.postDeployOnly must be a boolean")
    if "productionOnly" in entry:
        require(isinstance(entry["productionOnly"], bool), f"{path}.productionOnly must be a boolean")
    require(
        not (entry.get("localOnly") and entry.get("productionOnly")),
        f"{path} cannot be both localOnly and productionOnly",
    )
    require(isinstance(entry["id"], str) and ID_PATTERN.fullmatch(entry["id"]), f"{path}.id is invalid")
    require(
        isinstance(entry["feature"], str) and ID_PATTERN.fullmatch(entry["feature"]),
        f"{path}.feature is invalid",
    )
    url = entry["url"]
    is_hash_route = isinstance(url, str) and url.startswith("#")
    is_document_route = isinstance(url, str) and bool(re.fullmatch(r"[a-z0-9][^\s:#]*(?:#[A-Za-z0-9_-]+)?", url))
    require(is_hash_route or is_document_route, f"{path}.url must be a local hash or document route")
    description = entry["description"]
    require(isinstance(description, str) and 12 <= len(description) <= 160, f"{path}.description length is invalid")
    require(not any(c in description for c in "\r\n<>"), f"{path}.description must be one line of plain text")

    expectations = entry["expectations"]
    require(isinstance(expectations, dict), f"{path}.expectations must be an object")
    allowed = frozenset(("hash", "pathname", "visible", "notVisible", "focus", "states", "banner"))
    require(set(expectations) <= allowed, f"{path}.expectations has unknown fields")
    for name in ("visible", "notVisible"):
        locators = expectations.get(name)
        require(isinstance(locators, list) and locators, f"{path}.expectations.{name} must not be empty")
        for locator_index, locator in enumerate(locators):
            validate_locator(locator, f"{path}.expectations.{name}[{locator_index}]")
            if (
                name == "visible"
                and entry["feature"] == "scenario-city-career"
                and not entry.get("localOnly")
            ):
                require(
                    "text" not in locator,
                    f"{path}.expectations.visible[{locator_index}] must assert staffing structure, "
                    "not mutable live-record text",
                )
    if "hash" in expectations:
        require(
            isinstance(expectations["hash"], str) and expectations["hash"].startswith("#"),
            f"{path}.expectations.hash must be a hash route",
        )
    if "pathname" in expectations:
        require(
            isinstance(expectations["pathname"], str)
            and expectations["pathname"].startswith("/")
            and not any(character.isspace() for character in expectations["pathname"]),
            f"{path}.expectations.pathname must be an absolute local path",
        )
    require(
        not ("hash" in expectations and "pathname" in expectations),
        f"{path}.expectations cannot require both hash and pathname",
    )
    if "focus" in expectations:
        require(isinstance(expectations["focus"], str) and expectations["focus"], f"{path}.expectations.focus is invalid")
    for state_index, state in enumerate(expectations.get("states", [])):
        validate_state(state, f"{path}.expectations.states[{state_index}]")
    if "banner" in expectations:
        banner = expectations["banner"]
        require(isinstance(banner, dict), f"{path}.expectations.banner must be an object")
        require(set(banner) <= {"selector", "visible", "text"}, f"{path}.expectations.banner has unknown fields")
        require(isinstance(banner.get("selector"), str) and banner["selector"], f"{path}.expectations.banner.selector is required")
        require(isinstance(banner.get("visible"), bool), f"{path}.expectations.banner.visible must be boolean")
        if "text" in banner:
            require(banner["visible"], f"{path}.expectations.banner.text requires a visible banner")
            require(isinstance(banner["text"], str) and banner["text"], f"{path}.expectations.banner.text is invalid")


def main() -> None:
    manifest = json.loads(MANIFEST_PATH.read_text())
    schema = json.loads(SCHEMA_PATH.read_text())
    require(schema.get("$schema") == "https://json-schema.org/draft/2020-12/schema", "schema draft is not declared")
    require(
        set(manifest) == {"$schema", "schemaVersion", "capabilities", "entries"},
        "manifest root fields differ from the schema",
    )
    require(manifest["$schema"] == "./demo-links.schema.json", "manifest must link its sibling schema")
    require(manifest["schemaVersion"] == 2, "unsupported manifest schemaVersion")
    entries = manifest["entries"]
    require(isinstance(entries, list) and len(entries) >= 12, "manifest needs at least 12 demo entries")
    for index, entry in enumerate(entries):
        validate_entry(entry, index)
    ids = [entry["id"] for entry in entries]
    require(len(ids) == len(set(ids)), "entry ids must be unique")
    capabilities = manifest["capabilities"]
    require(isinstance(capabilities, dict), "capabilities must be an object")
    require(set(capabilities) == {"updatedOn", "entryIds"}, "capabilities fields differ from the schema")
    try:
        date.fromisoformat(capabilities["updatedOn"])
    except (TypeError, ValueError):
        raise AssertionError("capabilities.updatedOn must be an ISO calendar date") from None
    capability_ids = capabilities["entryIds"]
    require(isinstance(capability_ids, list), "capabilities.entryIds must be an array")
    require(6 <= len(capability_ids) <= 12, "capabilities.entryIds must contain 6–12 entries")
    require(len(capability_ids) == len(set(capability_ids)), "capabilities.entryIds must be unique")
    entries_by_id = {entry["id"]: entry for entry in entries}
    missing = [entry_id for entry_id in capability_ids if entry_id not in entries_by_id]
    require(not missing, f"capabilities references unknown entries: {', '.join(missing)}")
    local_only = [entry_id for entry_id in capability_ids if entries_by_id[entry_id].get("localOnly")]
    require(not local_only, f"capabilities cannot feature local-only entries: {', '.join(local_only)}")
    print(
        f"demo-links: {len(entries)} public routes and {len(capability_ids)} curated capabilities "
        "match schema version 2"
    )


if __name__ == "__main__":
    main()
