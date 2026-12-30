/**
 * Browser half of the "Cite or reproduce" row (site/cite_or_reproduce.mjs).
 *
 * One delegated click listener copies the citation text a Copy citation button
 * carries, so a row that a page re-renders after scripts load keeps working
 * without being bound again. No imports: every record and list page can load
 * this module without pulling the replay or as-of code.
 */

const ROW = "[data-cite-reproduce]";
const COPY_BUTTON = '[data-cite-control="citation"], [data-cite-control="plain-link"], [data-cite-control="dated-link"]';

async function writeClipboard(text) {
  try {
    if (globalThis.navigator?.clipboard?.writeText) {
      await globalThis.navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fall back below */ }
  const doc = globalThis.document;
  let area = null;
  try {
    area = doc.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    doc.body.append(area);
    area.select();
    return doc.execCommand("copy") === true;
  } catch {
    return false;
  } finally {
    area?.remove();
  }
}

/** Copy one button's citation or link and announce what was copied in the row's status line. */
export async function copyCitation(button, { copy = writeClipboard } = {}) {
  const row = button?.closest?.(ROW);
  const status = row?.querySelector?.("[data-cite-status]");
  const value = button?.getAttribute?.("data-copy-text") ?? button?.getAttribute?.("data-citation") ?? "";
  let ok = false;
  try { ok = await copy(value); } catch { ok = false; }
  if (status) status.textContent = ok ? (button.getAttribute("data-cite-copied") || "Citation copied") : "";
  return ok;
}

/** Install the delegated listener once per document. */
export function installCiteOrReproduce(doc = globalThis.document) {
  if (!doc?.addEventListener || doc.__citeOrReproduceInstalled) return false;
  doc.__citeOrReproduceInstalled = true;
  doc.addEventListener("click", (event) => {
    const button = event.target?.closest?.(`${ROW} ${COPY_BUTTON}`);
    if (button) copyCitation(button);
  });
  return true;
}

installCiteOrReproduce();
