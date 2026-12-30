import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { vendorStemMatchKey } from "../../site/vendor_stem.mjs";
import { CHANNEL_SCHEMA } from "../src/lib/data_plane_manifest.mjs";

// Whole published records for a few companies, fiscal 2026 as read December 26, 2026.
const SLICE = JSON.parse(readFileSync(new URL("./fixtures/vendor_payments_slice.json", import.meta.url), "utf8"));
const sha = (value) => createHash("sha256").update(value).digest("hex");
let channels = 0;

/** Worker settings for a data store that holds the slice as a published release, with any other `data/` files named. */
export function vendorPaymentsDataPlane({ payments = true, files = {}, releases = {}, heads = {} } = {}) {
  const objects = new Map();
  const routes = {};
  const put = (path, dataset, document) => {
    const text = `${JSON.stringify(document)}\n`;
    objects.set(`objects/${sha(text)}`, text);
    routes[`data/${path}`] = { dataset_id: dataset, release_id: "r1", object_key: `objects/${sha(text)}`, sha256: sha(text), content_type: "application/json" };
  };
  for (const [path, document] of Object.entries(files)) put(path, path.split("/")[0], document);
  if (payments) {
    const { index, names, payees } = SLICE;
    const at = (name, document) => put(`vendor-payments/${name}`, "vendor-payments", document);
    at("index.json", index);
    at("names.json", names);
    const header = { build_commit: "c".repeat(40), measure: "money_paid", source: index.source };
    const shards = Object.groupBy(Object.entries(payees), ([key]) => sha(key).slice(0, 2));
    for (const [id, rows] of Object.entries(shards)) at(`shards/${id}.json`, { ...header, payees: Object.fromEntries(rows) });
    const stems = Object.groupBy(Object.values(payees), ({ name }) => vendorStemMatchKey(name));
    const lists = Object.groupBy(Object.entries(stems), ([stem]) => sha(stem)[0]);
    for (const id of "0123456789abcdef") at(`stems/${id}.json`, { stems: Object.fromEntries((lists[id] || []).map(([stem, held]) => [stem, held.map(({ slug }) => slug)])) });
  }
  const channel = `vendor-payments-fixture-${channels += 1}`;
  objects.set(`channels/${channel}.json`, JSON.stringify({
    schema: CHANNEL_SCHEMA, channel, routes,
    datasets: Object.fromEntries(Object.entries(releases).map(([dataset, release_id]) => [dataset, { release_id }])),
  }));
  for (const [group, head] of Object.entries(heads)) {
    objects.set(`${channel}/heads/${group}.json`, JSON.stringify(head));
  }
  return {
    DATA_PLANE_ENABLED: "true",
    DATA_PLANE_CHANNEL: channel,
    DATA_PLANE: { get: async (key) => (objects.has(key) ? { body: objects.get(key), text: async () => objects.get(key), json: async () => JSON.parse(objects.get(key)) } : null) },
  };
}
