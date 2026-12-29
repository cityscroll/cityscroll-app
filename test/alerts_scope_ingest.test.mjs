import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const html = readFileSync(new URL("../site/index.html", import.meta.url), "utf8");

test("the main alert flow renders one keyword input, not two synchronized copies", () => {
  const tab = html.slice(html.indexOf('id="tab-alerts"'), html.indexOf('id="tab-notice"'));
  const keywordLabels = [...tab.matchAll(/<label\b[^>]*for="([^"]+)"[^>]*>([\s\S]*?)<\/label>/g)]
    .map(([, control, label]) => ({
      control,
      label: label.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().toLowerCase(),
    }))
    .filter(({ label }) => label.includes("keyword") && label.includes("optional"));
  assert.deepEqual(keywordLabels.map(({ control }) => control), ["quiznarrow"]);
  assert.doesNotMatch(tab, /id="amoneykw"/);
});
