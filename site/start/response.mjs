const previewAssets = '<link rel="stylesheet" href="/start/preview.css"><script type="module" src="/start/preview.mjs"></script>';

export const START_HOMEPAGE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="CityScroll helps people follow what New York City government is doing through one shared civic data hub.">
  <link rel="canonical" href="https://cityscroll.org/">
  <title>CityScroll</title>
  <link rel="stylesheet" href="/brand.css">
  <link rel="stylesheet" href="/start/preview.css">
  <script type="module" src="/legacy_hash_forward.mjs"></script>
  <script type="module" src="/start/preview.mjs"></script>
</head>
<body class="start-page" data-start-page>
  <nav id="cityscroll-start-nav" aria-label="CityScroll">
    <a href="/" aria-current="page">Homepage</a>
    <a href="/wincitywork/">WinCityWork</a>
    <a href="/browse/">CityScroll Data Hub</a>
    <a href="/about.html">About</a>
    <a href="/about.html?intent=general#fbmessage">Contact</a>
  </nav>
  <main class="start-main" id="content">
    <header class="start-hero">
      <h1>Follow what New York City is doing</h1>
      <p>CityScroll is built by technologists to help New Yorkers follow city government through one shared civic data hub. Pick a starting point below.</p>
    </header>

    <div class="start-cards">
      <section class="start-card start-primary" aria-labelledby="start-procurement">
        <p class="start-eyebrow">Live</p>
        <h2 id="start-procurement">Procurement</h2>
        <p>WinCityWork helps small businesses find and prepare for NYC contract opportunities. The Demo uses sample data so you can walk through the workflow before working with live notices.</p>
        <a class="start-button" href="/wincitywork/demo">Open the WinCityWork Demo</a>
        <a class="start-secondary-link" href="/about.html?intent=beta#fbmessage">Join as a beta tester →</a>
      </section>
      <section class="start-card" aria-labelledby="start-exams">
        <p class="start-eyebrow">Research</p>
        <h2 id="start-exams">Civil service exams</h2>
        <p>We’re researching what gets in the way of finding or preparing for a civil service exam.</p>
        <a href="/about.html?intent=inquiry&amp;topic=civil-service-exams#fbmessage">Help shape this research</a>
      </section>
      <section class="start-card" aria-labelledby="start-boards">
        <p class="start-eyebrow">Research</p>
        <h2 id="start-boards">Community boards</h2>
        <p>We’re researching how community board district managers route residents’ requests and follow up.</p>
        <a href="/about.html?intent=inquiry&amp;topic=community-boards#fbmessage">Help shape this research</a>
      </section>
    </div>

    <section class="start-records" aria-labelledby="start-records-title">
      <h2 id="start-records-title"><a href="/browse/">CityScroll Data Hub</a></h2>
      <p>Explore linked public records from across city agencies — wider than the City Record alone — to trace what a notice connects to and see what you can do next.</p>
      <ul>
        <li><a href="/following/">Follow City Record email alerts</a></li>
        <li><a href="/browse/exams/">Browse civil service exams</a></li>
        <li><a href="/browse/meetings/">Browse government meetings, including community boards</a></li>
      </ul>
      <p><a href="/guide/reference/sources-and-coverage/">See where these records come from</a></p>
    </section>
  </main>
</body>
</html>
`;

// Shared by the Worker query-less root and the Pages root-query dispatch.
// Five-minute public freshness stays; must-revalidate and nosniff are the
// Pages-primary home profile checked on apex, www, and pages.dev.
const PROMOTED_HOME_HEADERS = Object.freeze({
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "public, max-age=300, must-revalidate",
  "X-Content-Type-Options": "nosniff",
});

export function handleStartHomepage(request) {
  return new Response(request?.method === "HEAD" ? null : START_HOMEPAGE_HTML, {
    status: 200,
    headers: PROMOTED_HOME_HEADERS,
  });
}

/**
 * Query parameters the legacy Near You document on `/` reads as functional
 * deep links. Names come from the `#map` scope parser used by
 * `scopeFromNearYouUrl`, the geography navigation state, the area-directory
 * filter, and the Near You language read. Tracking and unrecognized
 * parameters are absent, so they stay on the promoted homepage.
 */
export const NEAR_YOU_ROOT_DEEP_LINK_PARAMS = Object.freeze([
  "action",
  "actionBasis",
  "agency",
  "area_q",
  "asset",
  "attendance",
  "basis",
  "boro",
  "category",
  "cd",
  "closing",
  "compare",
  "council",
  "drawer",
  "eligibility",
  "experience",
  "facet",
  "family",
  "fee",
  "focus",
  "format",
  "future",
  "geo",
  "group",
  "id",
  "interest",
  "kind",
  "lang",
  "lens",
  "level",
  "lookupType",
  "m",
  "max",
  "method",
  "min",
  "mode",
  "months",
  "name",
  "nearMe",
  "neighborhood",
  "noticeType",
  "parent",
  "placeRole",
  "price",
  "procedure",
  "process",
  "q",
  "role",
  "route",
  "salary",
  "scope",
  "sort",
  "stage",
  "standard",
  "state",
  "status",
  "surface",
  "tab",
  "type",
  "view",
  "when",
  "window",
]);

const NEAR_YOU_ROOT_DEEP_LINK_PARAM_SET = new Set(NEAR_YOU_ROOT_DEEP_LINK_PARAMS);

/** True when a root query carries at least one recognized Near You parameter. */
export function nearYouRootSearchSelectsLegacy(search) {
  const query = String(search || "");
  const params = new URLSearchParams(query.startsWith("?") ? query.slice(1) : query);
  for (const key of params.keys()) {
    if (NEAR_YOU_ROOT_DEEP_LINK_PARAM_SET.has(key)) return true;
  }
  return false;
}

export function startRedirectResponse(search = "") {
  return new Response(null, {
    status: 301,
    headers: {
      Location: search ? `/${search}` : "/",
      "Cache-Control": "public, max-age=300",
    },
  });
}

export function usesStartPreview(request) {
  return (request.headers.get("cookie") || "").split(";").some(value => value.trim() === "cityscroll_start_preview=1");
}

export function startPreviewRequest(request) {
  const headers = new Headers(request.headers);
  headers.delete("If-None-Match");
  headers.delete("If-Modified-Since");
  return new Request(request, { headers });
}

export function startPreviewResponse(response, Rewriter = globalThis.HTMLRewriter) {
  if (!response.ok || !response.body || !response.headers.get("content-type")?.startsWith("text/html") || !Rewriter) return response;
  const headers = new Headers(response.headers);
  headers.delete("Content-Length");
  headers.delete("ETag");
  headers.delete("Last-Modified");
  return new Rewriter().on("head", {
    element(head) { head.append(previewAssets, { html: true }); },
  }).transform(new Response(response.body, { status: response.status, statusText: response.statusText, headers }));
}
