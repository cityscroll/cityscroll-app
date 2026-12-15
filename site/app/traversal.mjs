import {
  appendTraversalHop,
  renderTraversalPath,
  resolveTraversalBackHref,
  scopeFromTraversalHref,
  stripTraversalPath,
  traversalFromHref,
} from "../traversal_path.mjs";

function clean(value, max = 240) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function currentHref() {
  return stripTraversalPath(location.hash ? location.hash : `${location.pathname}${location.search}`);
}

function ensureStyles() {
  if ([...document.querySelectorAll("link")].some((link) => link.dataset.traversalStyle === "1")) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = "/traversal.css";
  link.dataset.traversalStyle = "1";
  document.head.appendChild(link);
}

function cleanDestinationName(value) {
  return clean(value).replace(/\s*[→↗]+$/g, "").trim();
}

function currentNode() {
  const civic = document.querySelector("main[data-civic-object-kind], [data-node-document='1'][data-civic-object-kind]");
  if (civic) {
    const ref = civic.dataset.subjectRef || "";
    const split = ref.indexOf(":");
    return {
      kind: civic.dataset.civicObjectKind || (split > 0 ? ref.slice(0, split) : "record"),
      id: split > 0 ? ref.slice(split + 1) : ref || null,
      name: clean(civic.querySelector("h1")?.textContent) || "record",
      href: currentHref(),
    };
  }
  const notice = document.querySelector("[data-notice-id]");
  if (notice) return {
    kind: "notice",
    id: notice.dataset.noticeId || null,
    name: clean(notice.querySelector(".rolename")?.textContent) || "Notice",
    href: currentHref(),
  };
  const official = document.querySelector("[data-official-id]");
  if (official) return { kind: "official", id: official.dataset.officialId, name: clean(official.querySelector(".rolename")?.textContent), href: currentHref() };
  const agency = document.querySelector("[data-agency-id]");
  if (agency) return { kind: "agency", id: agency.dataset.agencyId, name: clean(agency.dataset.agencyName || agency.querySelector(".rolename")?.textContent), href: currentHref() };
  const vendor = document.querySelector("[data-vendor-stem]");
  if (vendor) return { kind: "vendor", id: vendor.dataset.vendorStem, name: clean(vendor.querySelector(".rolename")?.textContent), href: currentHref() };
  const browse = document.querySelector("[data-browse-facet]");
  if (browse) {
    const heading = clean(document.querySelector(["main", "h1"].join(" "))?.textContent);
    return {
      kind: "browse",
      id: browse.dataset.browseFacet,
      name: heading || clean(browse.querySelector(".browse-static-summary")?.textContent) || browse.dataset.browseFacet,
      href: currentHref(),
    };
  }
  const near = document.querySelector("[data-near-you-root]");
  if (near) return { kind: "place", id: near.dataset.level || "near-you", name: clean(near.querySelector("h1")?.textContent) || "Place", href: currentHref() };
  return { kind: "record", id: null, name: clean(document.querySelector(["main", "h1"].join(" "))?.textContent) || "record", href: currentHref() };
}

function destinationFromLink(link) {
  const target = link.querySelector(".edge-summary-target")?.textContent
    || link.querySelector(".ui-link-label")?.textContent
    || link.dataset.pivotTargetName
    || link.textContent;
  return {
    kind: link.dataset.pivotTargetKind || "record",
    id: link.dataset.pivotTargetId || null,
    name: cleanDestinationName(target) || clean(link.dataset.pivotTargetKind) || "record",
    href: link.getAttribute("href") || "",
  };
}

function render() {
  const state = traversalFromHref(location.href);
  const markup = renderTraversalPath(state, { currentHref: currentHref() });
  updateBackControls();
  if (!markup) {
    document.querySelector(".traversal-path")?.remove();
    return;
  }
  const activePane = document.querySelector(".tabpane.active");
  const host = document.querySelector(["[data-near-you-root]", ".near-head"].join(" "))
    || activePane?.querySelector("#noticeview")
    || activePane?.querySelector(["#entityview", ">", "div"].join(" "))
    || activePane?.querySelector("#browseview")
    || document.querySelector("main");
  if (!host) return;
  const existing = document.querySelector(".traversal-path");
  if (existing?.parentElement === host) {
    if (existing.outerHTML !== markup) existing.outerHTML = markup;
    return;
  }
  // A clean notice route can hydrate after the initial shell. Keep its restored
  // trail with the active document instead of leaving it in a now-hidden pane.
  existing?.remove();
  host.insertAdjacentHTML("afterbegin", markup);
}

function updateBackControls() {
  const state = traversalFromHref(location.href);
  document.querySelectorAll("[data-traversal-back-fallback]").forEach((link) => {
    const fallback = link.dataset.traversalBackFallback || link.getAttribute("href") || "";
    link.setAttribute("href", resolveTraversalBackHref(location.href, fallback));
    link.dataset.routeBack = state.hops.length ? "traversal" : "fallback";
  });
}

function install() {
  document.addEventListener("click", (event) => {
    const link = event.target.closest?.("a[data-pivot-schema]");
    if (!link || link.dataset.pivotStatus === "held" || event.defaultPrevented
      || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey
      || link.target === "_blank") return;
    const href = link.getAttribute("href");
    if (!href || /^(?:https?:|mailto:)/i.test(href)) return;
    const source = currentNode();
    const destination = destinationFromLink(link);
    const hop = {
      source,
      relation: link.dataset.pivotRelationLabel || link.dataset.relation || "related records",
      destination,
      scope: scopeFromTraversalHref(source.href, window.LANG || "en"),
    };
    const result = appendTraversalHop(href, hop, traversalFromHref(location.href));
    if (!result.href) return;
    event.preventDefault();
    location.assign(result.href);
  });
  addEventListener("hashchange", render);
  addEventListener("popstate", render);
  if (typeof MutationObserver === "function") {
    for (const selector of ["#entityview", "#noticeview", "#browseview"]) {
      const target = document.querySelector(selector);
      if (target) new MutationObserver(render).observe(target, { childList: true, subtree: true });
    }
  }
  render();
}

globalThis.CrolTraversal = Object.freeze({ render });
if (document.body) { ensureStyles(); install(); }
