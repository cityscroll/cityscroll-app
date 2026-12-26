/** Preserve the selected product language on ordinary guide navigation. */
import { SELECTABLE_LANGS } from "./route_migration.mjs";

export function guidePathLocale(pathname) {
  const candidate = String(pathname).split("/")[2];
  return SELECTABLE_LANGS.includes(candidate) ? candidate : null;
}

/** Locale is part of the static guide route; product scope stays in its query. */
export function guideDocumentHref(href, language = "en") {
  if (!SELECTABLE_LANGS.includes(language)) throw new TypeError("Unsupported guide language");
  const target = new URL(href, "https://cityscroll.org");
  if (target.origin !== "https://cityscroll.org" || !target.pathname.startsWith("/guide/")) return href;
  const current = guidePathLocale(target.pathname);
  const rest = current ? target.pathname.slice(`/guide/${current}/`.length) : target.pathname.slice(7);
  target.pathname = language === "en" ? `/guide/${rest}` : `/guide/${language}/${rest}`;
  target.searchParams.delete("lang");
  return `${target.pathname}${target.search}${target.hash}`;
}

/** Resolve URL locale before storage; usable by Pages without browser state. */
export function guideLocaleRedirect(current, savedLanguage = "en") {
  const url = new URL(current);
  if (!url.pathname.startsWith("/guide/")) return null;
  const explicit = url.searchParams.get("lang");
  const pathLanguage = guidePathLocale(url.pathname);
  const selected = SELECTABLE_LANGS.includes(explicit) ? explicit : pathLanguage || savedLanguage;
  if (!SELECTABLE_LANGS.includes(selected)) return null;
  const next = new URL(guideDocumentHref(url.pathname + url.search + url.hash, selected), url);
  // An explicit English choice must override the saved preference after navigation.
  if (selected === "en" && explicit === "en") next.searchParams.set("lang", "en");
  return next.pathname === url.pathname && next.search === url.search ? null : next.pathname + next.search + next.hash;
}

export function guideNavigationHref(href, current, savedLanguage = "en") {
  const base = new URL(current);
  const explicit = base.searchParams.get("lang");
  const language = SELECTABLE_LANGS.includes(explicit) ? explicit
    : guidePathLocale(base.pathname) || (SELECTABLE_LANGS.includes(savedLanguage) ? savedLanguage : "en");
  const target = new URL(href, base);
  if (target.origin !== base.origin || !href.startsWith("/") || href.startsWith("//")
      || target.pathname.startsWith("/media/")) return href;
  if (target.pathname.startsWith("/guide/")) {
    const translated = guideDocumentHref(href, language);
    if (language === "en" && explicit === "en") {
      const english = new URL(translated, base);
      english.searchParams.set("lang", "en");
      return english.pathname + english.search + english.hash;
    }
    return translated;
  }
  if (language === "en" && explicit !== "en") return href;
  // Carry only language. Authored query, date, evidence and trail scope stays intact;
  // unknown parameters and credentials on the guide URL never reach product links.
  target.searchParams.set("lang", language);
  return `${target.pathname}${target.search}${target.hash}`;
}

/** Each translation is its own address; an explicit English pick beats a saved preference. */
export function guideLanguageChoiceHref(pathname, language) {
  return guideDocumentHref(pathname, language) + (language === "en" ? "?lang=en" : "");
}

/**
 * Open the picked translation. Some browsers change a closed select on every
 * arrow key, so a change made by the key itself waits for Enter or for focus to
 * leave; otherwise a keyboard reader could never get past the first language in
 * the list. A pick from the open list goes straight through.
 */
export function bindGuideLanguageSelect(select, {
  pathname = location.pathname,
  open = href => location.assign(href),
  save = language => localStorage.setItem("crol_lang", language),
} = {}) {
  const shown = guidePathLocale(pathname) || "en";
  let stepping = false;
  let opened = null;
  const commit = () => {
    if (select.value === shown || select.value === opened) return;
    opened = select.value;
    try { save(opened); } catch { /* Private browsing. */ }
    open(guideLanguageChoiceHref(pathname, opened));
  };
  const step = (event) => {
    if (event.key === "Enter") return commit();
    stepping = true;
    setTimeout(() => { stepping = false; });
  };
  select.addEventListener("keydown", step);
  select.addEventListener("keypress", step);
  select.addEventListener("change", () => { if (!stepping) commit(); });
  select.addEventListener("blur", commit);
  // Back to this page from another translation: name the language on screen.
  addEventListener("pageshow", () => { select.value = shown; opened = null; });
}

if (typeof document !== "undefined") {
  let savedLanguage = "en";
  try { savedLanguage = localStorage.getItem("crol_lang") || "en"; } catch {}
  const redirect = guideLocaleRedirect(location.href, savedLanguage);
  if (redirect) location.replace(redirect);
  const select = document.getElementById("langSelect");
  if (select) bindGuideLanguageSelect(select);
  const authored = new WeakMap();
  const update = () => {
    let saved = "en";
    try { saved = localStorage.getItem("crol_lang") || "en"; } catch { /* Private browsing. */ }
    for (const link of document.querySelectorAll('a[href^="/"]')) {
      if (!authored.has(link)) authored.set(link, link.getAttribute("href"));
      link.setAttribute("href", guideNavigationHref(authored.get(link), location.href, saved));
    }
  };
  update();
  // Let the browser own navigation, modified clicks and Back/scroll restoration.
  addEventListener("pageshow", update);
}
