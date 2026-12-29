// Contract test: the year-2090 "rolling deadline" honesty rule (see docs/drift-inventory.md #3,
// now fixed — this was the one documented one-way gap in the original inventory: the worker had
// it, the site didn't, so a live Solicitation with a placeholder due date rendered on the public
// site as something like "23,000+ days left" instead of an honest label). Both sides must now
// agree on WHICH due dates are rolling placeholders, and use the exact same wording for it.
//
//   node --test test/contract/rolling_deadline.test.mjs   (from the repository root)

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const windowStub = { LANG: "en", LANG_META: { en: { intlDate: "en-US" } } };
const i18nSrc = readFileSync(join(ROOT, "site", "i18n.js"), "utf8");
const { t } = new Function("window", i18nSrc + "\nreturn { t: window.t };")(windowStub);

test("the public label keeps the established plain-language phrase", () => {
  assert.equal(t("rolling_deadline_tag"), "no fixed deadline (rolling)");
});
