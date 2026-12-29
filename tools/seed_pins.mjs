// The one connected preparation step. Do not populate a checkout or follow
// a URL supplied by a pull request. Keep all downloads serial and resumable.
import { readFileSync } from "node:fs";
import { pinnedObject } from "./lib/pinned_object_cache.mjs";

let downloads = 0;
let checked = 0;
for (const cohort of ["meetings", "contracts-awards", "org-entity-geo", "lookup-tail"]) {
  const { readPinnedFile } = await import(`./hydrate_${cohort.replaceAll("-", "_")}_release.mjs`);
  const pin = JSON.parse(readFileSync(`ops/first-class-refresh/${cohort}-release-pin.json`, "utf8"));
  for (const dataset of pin.datasets) {
    for (const file of dataset.files) {
      await pinnedObject(file, async () => {
        downloads++;
        return readPinnedFile(fetch, "https://cityscroll.org", dataset, file);
      }, { mode: "seed" });
      checked++;
    }
  }
  console.log(`${cohort} complete. Verified ${checked} files so far, downloaded ${downloads}.`);
}

{
  const { readPinnedFile } = await import("./hydrate_application_runtime_release.mjs");
  const pin = JSON.parse(readFileSync("ops/first-class-refresh/application-runtime-release-pin.json", "utf8"));
  for (const file of pin.files) {
    await pinnedObject(file, async () => {
      downloads++;
      return readPinnedFile(fetch, "https://cityscroll.org", null, file);
    }, { mode: "seed" });
    checked++;
  }
  console.log(`application-runtime complete. Verified ${checked} files so far, downloaded ${downloads}.`);
}
