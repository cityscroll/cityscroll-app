const links = [
  ["/", "Homepage"],
  ["/wincitywork/", "WinCityWork"],
  ["/browse/", "CityScroll Data Hub"],
  ["/about.html", "About"],
  ["/about.html?intent=general#fbmessage", "Contact"],
];

function loadPreviewStyles() {
  if (document.querySelector('link[href="/start/preview.css"]')) return;
  const styles = document.createElement("link");
  styles.rel = "stylesheet";
  styles.href = "/start/preview.css";
  document.head.append(styles);
}

function normalizePath(pathname) {
  let path = pathname.replace(/\/index\.html$/, "").replace(/\/$/, "") || "/";
  if (path === "/about") path = "/about.html";
  return path;
}

function renderNavigation() {
  document.querySelector("#cityscroll-start-nav")?.remove();
  loadPreviewStyles();
  const nav = document.createElement("nav");
  nav.id = "cityscroll-start-nav";
  nav.setAttribute("aria-label", "CityScroll");
  const current = normalizePath(location.pathname);
  for (const [href, label] of links) {
    const link = document.createElement("a");
    link.href = href;
    link.textContent = label;
    const url = new URL(href, location.origin);
    if (!url.search && !url.hash && normalizePath(url.pathname) === current) {
      link.setAttribute("aria-current", "page");
    }
    nav.append(link);
  }
  const skip = document.body.firstElementChild?.matches("a.skip, a.skip-link")
    ? document.body.firstElementChild
    : null;
  if (skip) skip.after(nav);
  else document.body.prepend(nav);
}

renderNavigation();
window.addEventListener("pageshow", event => {
  if (event.persisted) renderNavigation();
});
