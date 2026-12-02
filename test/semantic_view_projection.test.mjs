import assert from "node:assert/strict";
import test from "node:test";

import {
  SEMANTIC_VIEW_XML_CONTENT_TYPE,
  SEMANTIC_VIEW_XML_SCHEMA,
  extractCapabilityParityTokens,
  serializeCapabilityXml,
  wantsSemanticXml,
} from "../capabilities/semantic_view_projection.mjs";

test("serializeCapabilityXml emits deterministic, escaped UTF-8 XML", () => {
  const payloadA = {
    schema: "cityscroll.contracts_browse.v1",
    total_count: 2,
    items: [
      { id: "20261014020", display_title: "Screen & Degritting <Phase 1>", agency: "DEP" },
      { id: "20261015017", display_title: "FDNY Pumper\u0000Truck", agency: "DCAS" },
    ],
  };
  // Different object key insertion order must produce identical bytes.
  const payloadB = {
    items: [
      { agency: "DEP", display_title: "Screen & Degritting <Phase 1>", id: "20261014020" },
      { agency: "DCAS", display_title: "FDNY Pumper\u0000Truck", id: "20261015017" },
    ],
    total_count: 2,
    schema: "cityscroll.contracts_browse.v1",
  };

  const xmlA = serializeCapabilityXml("contracts.browse@1", payloadA, {
    route: "/browse/contracts/",
    generatedAt: "2026-12-01T22:00:00Z",
  });
  const xmlB = serializeCapabilityXml("contracts.browse@1", payloadB, {
    route: "/browse/contracts/",
    generatedAt: "2026-12-01T22:00:00Z",
  });

  assert.equal(xmlA, xmlB);
  assert.equal(SEMANTIC_VIEW_XML_CONTENT_TYPE, "application/xml; charset=utf-8");
  assert.match(xmlA, new RegExp(`schema="${SEMANTIC_VIEW_XML_SCHEMA}"`));
  assert.match(xmlA, /capability="contracts\.browse@1"/);
  assert.match(xmlA, /Screen &amp; Degritting &lt;Phase 1&gt;/);
  assert.doesNotMatch(xmlA, /\u0000/);
});

test("serializeCapabilityXml safely wraps non-NCName object keys", () => {
  const xml = serializeCapabilityXml("entity.dossier.get@1", {
    "123-bad": "value",
    "xmlReserved": true,
    "nested": null,
  });
  assert.match(xml, /<entry key="123-bad">value<\/entry>/);
  assert.match(xml, /<entry key="xmlReserved" type="boolean">true<\/entry>/);
  assert.match(xml, /<nested null="true"\/>/);
});

test("wantsSemanticXml honors explicit ?format=xml and Accept XML but never browser wildcards", () => {
  assert.equal(wantsSemanticXml({ accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" }), false);
  assert.equal(wantsSemanticXml({ accept: "*/*" }), false);
  assert.equal(wantsSemanticXml({ accept: "application/xml" }), true);
  assert.equal(wantsSemanticXml({ accept: "text/xml;q=1.0, text/html;q=0.5" }), true);
  assert.equal(wantsSemanticXml({ accept: "text/html" }, "https://cityscroll.org/browse/contracts/?format=xml"), true);
});

test("extractCapabilityParityTokens extracts canonical ids, titles, and counts", () => {
  const tokens = extractCapabilityParityTokens({
    total_count: 40,
    items: [
      { request_id: "20261014020", display_title: "Multi-Rake Climber Screen" },
      { contract_id: "CT102520258802328", title: "Janitorial and Cleaning Services" },
    ],
  });
  assert.deepEqual(tokens.ids, ["20261014020", "CT102520258802328"]);
  assert.deepEqual(tokens.titles, ["Multi-Rake Climber Screen", "Janitorial and Cleaning Services"]);
  assert.deepEqual(tokens.counts, { total_count: 40 });
});
