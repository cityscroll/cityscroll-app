// Progressive enhancement for /browse/contracts/.
//
// The server-rendered document is complete without this module: the filter form
// is a plain GET form and every control is a link. Here, a filter change or a
// page link fetches the same address the browser would have navigated to and
// swaps only the results region, then records the address in history. Any
// failure falls back to a normal navigation. A row's dated steps open inline
// from its data-trail attribute. Nothing here reads another origin.

const REGION = "[data-contracts-region]";

function trailHost(row) {
  // Record cards no longer wrap the title in .cap-row-main. The trail control
  // hangs on that wrapper when it is still there, and on the card itself when
  // it is not, so the enhancement never calls append on null.
  return row.querySelector(".cap-row-main") || row;
}

function trailDrawer(trail) {
  const list = document.createElement("ul");
  list.className = "cap-trail-drawer";
  for (const step of String(trail || "").split("|")) {
    const item = document.createElement("li");
    item.textContent = step;
    list.append(item);
  }
  return list;
}

function bindTrails(root) {
  for (const row of root.querySelectorAll("li.cap-row[data-trail]")) {
    if (row.querySelector(".cap-trail-toggle")) continue;
    const host = trailHost(row);
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "cap-trail-toggle";
    toggle.setAttribute("aria-expanded", "false");
    toggle.textContent = "Contract trail";
    toggle.addEventListener("click", () => {
      const open = toggle.getAttribute("aria-expanded") === "true";
      const existing = row.querySelector(".cap-trail-drawer");
      if (open && existing) {
        existing.remove();
        toggle.setAttribute("aria-expanded", "false");
        return;
      }
      host.append(trailDrawer(row.dataset.trail));
      toggle.setAttribute("aria-expanded", "true");
    });
    host.append(toggle);
  }
}

async function swap(url, { push }) {
  const region = document.querySelector(REGION);
  if (!region) return false;
  region.classList.add("cap-contracts-busy");
  try {
    const response = await fetch(url, { headers: { Accept: "text/html" }, credentials: "same-origin" });
    if (!response.ok) return false;
    const next = new DOMParser().parseFromString(await response.text(), "text/html");
    const fresh = next.querySelector(REGION);
    if (!fresh) return false;
    region.replaceChildren(...fresh.childNodes);
    document.title = next.title || document.title;
    if (push) history.pushState(null, "", url);
    bindTrails(region);
    region.querySelector(".cap-result-count, .cap-empty h2")?.setAttribute("tabindex", "-1");
    region.querySelector(".cap-result-count, .cap-empty h2")?.focus({ preventScroll: true });
    return true;
  } catch {
    return false;
  } finally {
    region.classList.remove("cap-contracts-busy");
  }
}

function plainClick(event) {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

document.addEventListener("submit", async (event) => {
  const form = event.target.closest?.("form[data-contracts-filters]");
  if (!form) return;
  const query = new URLSearchParams(new FormData(form));
  for (const [key, value] of [...query]) if (value === "") query.delete(key);
  const url = `${form.getAttribute("action")}${query.size ? `?${query}` : ""}`;
  event.preventDefault();
  if (!(await swap(url, { push: true }))) location.assign(url);
});

document.addEventListener("click", async (event) => {
  const link = event.target.closest?.("a[data-contracts-nav]");
  if (!link || !plainClick(event)) return;
  event.preventDefault();
  const url = link.getAttribute("href");
  if (!(await swap(url, { push: true }))) location.assign(url);
});

window.addEventListener("popstate", () => {
  swap(`${location.pathname}${location.search}`, { push: false }).then((ok) => { if (!ok) location.reload(); });
});

bindTrails(document);
