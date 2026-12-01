/**
 * Browser entry for the lifecycle spine on already-rendered documents.
 *
 * The markup is a tab list: clicking or pressing Enter/Space on a stage opens
 * its panel, and Left/Right/Home/End move between stages. Every stage stays a
 * tab stop so a keyboard reader can also Tab through all five. Without this
 * module the document still shows the open stage, and a <noscript> rule
 * reveals the rest.
 */

const SPINE_SELECTOR = "[data-lifecycle-spine]";
const READY_ATTRIBUTE = "data-lifecycle-spine-ready";

function lifecycleSpineTabs(spine) {
  return [...spine.querySelectorAll('[role="tab"][data-lifecycle-stage]')];
}

export function selectLifecycleStage(spine, tab, { focus = false } = {}) {
  if (!spine || !tab) return false;
  for (const candidate of lifecycleSpineTabs(spine)) {
    const selected = candidate === tab;
    candidate.setAttribute("aria-selected", selected ? "true" : "false");
    const panel = spine.querySelector(`#${candidate.getAttribute("aria-controls")}`);
    if (panel) panel.hidden = !selected;
  }
  if (focus) tab.focus();
  return true;
}

export function bindLifecycleSpine(spine) {
  if (!spine || spine.getAttribute(READY_ATTRIBUTE) === "1") return false;
  const tabs = lifecycleSpineTabs(spine);
  if (!tabs.length) return false;
  for (const tab of tabs) {
    tab.addEventListener("click", () => selectLifecycleStage(spine, tab));
    tab.addEventListener("keydown", (event) => {
      const index = tabs.indexOf(tab);
      let next = null;
      if (event.key === "ArrowRight") next = tabs[(index + 1) % tabs.length];
      else if (event.key === "ArrowLeft") next = tabs[(index - 1 + tabs.length) % tabs.length];
      else if (event.key === "Home") next = tabs[0];
      else if (event.key === "End") next = tabs[tabs.length - 1];
      if (!next) return;
      event.preventDefault();
      selectLifecycleStage(spine, next, { focus: true });
    });
  }
  spine.setAttribute(READY_ATTRIBUTE, "1");
  return true;
}

export function bootLifecycleSpines(root = typeof document === "undefined" ? null : document) {
  if (!root || typeof root.querySelectorAll !== "function") return 0;
  let bound = 0;
  for (const spine of root.querySelectorAll(SPINE_SELECTOR)) {
    if (bindLifecycleSpine(spine)) bound += 1;
  }
  return bound;
}

const lifecycleDocument = typeof document === "undefined" ? null : document;
if (lifecycleDocument) {
  if (lifecycleDocument.readyState === "loading") {
    lifecycleDocument.addEventListener("DOMContentLoaded", () => bootLifecycleSpines(lifecycleDocument), { once: true });
  } else {
    bootLifecycleSpines(lifecycleDocument);
  }
}
