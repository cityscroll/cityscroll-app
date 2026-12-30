/**
 * Browser half of the "Cite or reproduce" row (site/cite_or_reproduce.mjs).
 *
 * One delegated click listener copies the citation text a Copy citation button
 * carries, so a row that a page re-renders after scripts load keeps working
 * without being bound again. No imports: every record and list page can load
 * this module without pulling the replay or as-of code.
 */

const ROW = "[data-cite-reproduce], [data-assistant-prompts]";
const COPY_BUTTON = '[data-cite-control="citation"], [data-cite-control="plain-link"], [data-cite-control="dated-link"], [data-cite-control="assistant-prompt"]';
const PNG_BUTTON = '[data-cite-control="card-png"]';
const CARD_WIDTH = 1920;
const CARD_HEIGHT = 1080;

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

/** Render the 1920x1080 SVG card to a PNG in the browser and trigger download. */
export async function downloadCardPng(button, { fetchImpl = globalThis.fetch, doc = globalThis.document } = {}) {
  const row = button?.closest?.(ROW);
  const status = row?.querySelector?.("[data-cite-status]");
  const href = button?.getAttribute?.("data-card-svg-href") || "";
  const filename = button?.getAttribute?.("data-card-filename") || "cityscroll-card.png";
  if (!href || !doc || typeof fetchImpl !== "function") return null;
  let svgUrl = null;
  let pngUrl = null;
  try {
    const response = await fetchImpl(href, { headers: { Accept: "image/svg+xml" } });
    if (!response?.ok) return null;
    const svgText = await response.text();
    const svgBlob = new Blob([svgText], { type: "image/svg+xml;charset=utf-8" });
    svgUrl = URL.createObjectURL(svgBlob);
    const img = await new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = reject;
      image.src = svgUrl;
    });
    const canvas = doc.createElement("canvas");
    canvas.width = CARD_WIDTH;
    canvas.height = CARD_HEIGHT;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0, CARD_WIDTH, CARD_HEIGHT);
    const pngBlob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!pngBlob) return null;
    pngUrl = URL.createObjectURL(pngBlob);
    const link = doc.createElement("a");
    link.href = pngUrl;
    link.download = filename;
    doc.body.append(link);
    link.click();
    link.remove();
    if (status) status.textContent = button.getAttribute("data-cite-copied") || "Card PNG downloaded";
    return { width: canvas.width, height: canvas.height, bytes: pngBlob.size };
  } catch {
    return null;
  } finally {
    if (svgUrl) URL.revokeObjectURL(svgUrl);
    if (pngUrl) setTimeout(() => URL.revokeObjectURL(pngUrl), 1000);
  }
}

/**
 * The control a click landed on, when it sits inside a cite row or an assistant-prompt block.
 * ROW and the control lists are both selector lists, so they are matched in two steps: joining
 * them into one descendant selector would let the bare row match and swallow every click in it.
 */
function controlInRow(target, control) {
  const button = target?.closest?.(control);
  return button?.closest?.(ROW) ? button : null;
}

/** Install the delegated listener once per document. */
export function installCiteOrReproduce(doc = globalThis.document) {
  if (!doc?.addEventListener || doc.__citeOrReproduceInstalled) return false;
  doc.__citeOrReproduceInstalled = true;
  doc.addEventListener("click", (event) => {
    const copyBtn = controlInRow(event.target, COPY_BUTTON);
    if (copyBtn) {
      copyCitation(copyBtn);
      return;
    }
    const pngBtn = controlInRow(event.target, PNG_BUTTON);
    if (pngBtn) downloadCardPng(pngBtn);
  });
  return true;
}

installCiteOrReproduce();
