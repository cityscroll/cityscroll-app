// Progressive enhancement for /browse/meetings/.
//
// The server-rendered document is complete without this module: the filter form
// is a plain GET form, every control is a link, and "Next 25" is a page link.
// Here, a filter change or a chip, stage or first-page link fetches the same
// address the browser would have navigated to and swaps only the results
// region; "Next 25" becomes "Show 25 more" and appends the next page's rows to
// the list in place. Any failure falls back to a normal navigation. Nothing
// here reads another origin.

const REGION = "[data-meetings-region]";
const LIST = "[data-meetings-list]";
const COUNT = ".cap-result-count";

async function fetchDocument(url) {
  const response = await fetch(url, { headers: { Accept: "text/html" }, credentials: "same-origin" });
  if (!response.ok) return null;
  return new DOMParser().parseFromString(await response.text(), "text/html");
}

function setMoreLabel(root) {
  const more = root.querySelector("a[data-meetings-more]");
  if (more) more.textContent = more.textContent.replace(/^Next\b/, "Show").replace(/(\d+)$/, "$1 more");
}

function announce(region) {
  const target = region.querySelector(".cap-result-count, .cap-empty h2");
  if (!target) return;
  target.setAttribute("tabindex", "-1");
  target.focus({ preventScroll: true });
}

async function swap(url, { push }) {
  const region = document.querySelector(REGION);
  if (!region) return false;
  region.setAttribute("aria-busy", "true");
  try {
    const next = await fetchDocument(url);
    const fresh = next?.querySelector(REGION);
    if (!fresh) return false;
    region.replaceChildren(...fresh.childNodes);
    document.title = next.title || document.title;
    if (push) history.pushState(null, "", url);
    setMoreLabel(region);
    announce(region);
    return true;
  } catch {
    return false;
  } finally {
    region.removeAttribute("aria-busy");
  }
}

async function showMore(link) {
  const region = document.querySelector(REGION);
  const list = region?.querySelector(LIST);
  const count = region?.querySelector(COUNT);
  if (!list || !count) return false;
  link.setAttribute("aria-busy", "true");
  try {
    const next = await fetchDocument(link.getAttribute("href"));
    const rows = [...(next?.querySelectorAll(`${LIST} > li`) || [])];
    const nextCount = next?.querySelector(COUNT);
    if (!rows.length || !nextCount) return false;
    const firstNew = rows[0];
    list.append(...rows.map((row) => document.importNode(row, true)));
    const start = Number(count.dataset.start);
    const end = Number(nextCount.dataset.end);
    const total = Number(nextCount.dataset.total);
    count.dataset.end = String(end);
    count.textContent = `Showing ${start.toLocaleString("en-US")}–${end.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} ${count.dataset.noun || "meetings"}${count.textContent.includes(" · ") ? ` · ${count.textContent.split(" · ").pop()}` : ""}`;
    const pager = region.querySelector(".cap-pagination");
    const freshPager = next.querySelector(".cap-pagination");
    if (freshPager) {
      const fresher = document.importNode(freshPager, true);
      pager?.replaceWith(fresher);
      setMoreLabel(region);
    } else {
      pager?.remove();
    }
    list.querySelector(`[data-id="${CSS.escape(firstNew.dataset.id)}"] a`)?.focus({ preventScroll: false });
    return true;
  } catch {
    return false;
  } finally {
    link.removeAttribute("aria-busy");
  }
}

function plainClick(event) {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

document.addEventListener("submit", async (event) => {
  const form = event.target.closest?.("form[data-meetings-filters]");
  if (!form) return;
  const query = new URLSearchParams(new FormData(form));
  for (const [key, value] of [...query]) if (value === "") query.delete(key);
  const url = `${form.getAttribute("action")}${query.size ? `?${query}` : ""}`;
  event.preventDefault();
  if (!(await swap(url, { push: true }))) location.assign(url);
});

document.addEventListener("click", async (event) => {
  const more = event.target.closest?.("a[data-meetings-more]");
  if (more && plainClick(event)) {
    event.preventDefault();
    if (!(await showMore(more))) location.assign(more.getAttribute("href"));
    return;
  }
  const link = event.target.closest?.("a[data-meetings-nav]");
  if (!link || !plainClick(event)) return;
  event.preventDefault();
  const url = link.getAttribute("href");
  if (!(await swap(url, { push: true }))) location.assign(url);
});

window.addEventListener("popstate", () => {
  swap(`${location.pathname}${location.search}`, { push: false }).then((ok) => { if (!ok) location.reload(); });
});

setMoreLabel(document);
