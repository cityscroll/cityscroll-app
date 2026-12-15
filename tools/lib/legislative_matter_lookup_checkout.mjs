/**
 * Build-time read of the legislative matter lookup for static renderers,
 * capture tools, and tests.
 *
 * The lookup is a pinned data-plane release, restored into the checkout by
 * tools/hydrate_lookup_tail_release.mjs. Site modules never import it, because
 * the Pages deployment does not upload it; anything running from a checkout
 * reads the restored copy through this loader instead.
 */
import { readFile } from "node:fs/promises";

import { ensureLegislativeMatterLookup } from "../../site/legislative_hearing_consequence.mjs";

export const LEGISLATIVE_MATTER_LOOKUP_CHECKOUT_URL = new URL(
  "../../site/data/legislative_matter_lookup.json",
  import.meta.url,
);

export async function readLegislativeMatterLookupFromCheckout(url = LEGISLATIVE_MATTER_LOOKUP_CHECKOUT_URL) {
  let text;
  try {
    text = await readFile(url, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    throw new Error(
      "site/data/legislative_matter_lookup.json is not in this checkout; restore the pinned release with "
        + "node tools/hydrate_lookup_tail_release.mjs --source-dir . --disposable-tree",
      { cause: error },
    );
  }
  return JSON.parse(text);
}

/** Prime the lookup from the checkout copy; fails loudly when it was not restored. */
export function ensureLegislativeMatterLookupFromCheckout(url = LEGISLATIVE_MATTER_LOOKUP_CHECKOUT_URL) {
  return ensureLegislativeMatterLookup(() => readLegislativeMatterLookupFromCheckout(url));
}
