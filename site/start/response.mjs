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
      <p>CityScroll is made by technologists. Our mission is to help people follow what New York City government is doing. We do that with one shared data hub.</p>
      <p>Pick a path below.</p>
    </header>

    <div class="start-cards">
      <section class="start-card start-primary" aria-labelledby="start-procurement">
        <p class="start-eyebrow">Live</p>
        <h2 id="start-procurement">Procurement</h2>
        <p>WinCityWork is ready to use. This review opens its Demo. The Demo uses sample data. It is not a public record.</p>
        <a class="start-button" href="/wincitywork/lab?walkthrough=stage&amp;example=housing#discover">Open the WinCityWork Demo</a>
      </section>
      <section class="start-card" aria-labelledby="start-exams">
        <p class="start-eyebrow">Research</p>
        <h2 id="start-exams">Civil service exams</h2>
        <p>We’re researching what gets in the way of finding or preparing for a civil service exam.</p>
        <a href="/about.html?intent=inquiry&amp;topic=civil-service-exams#fbmessage">Ask a research question</a>
      </section>
      <section class="start-card" aria-labelledby="start-boards">
        <p class="start-eyebrow">Research</p>
        <h2 id="start-boards">Community boards</h2>
        <p>We’re researching how community board district managers route residents’ requests and follow up.</p>
        <a href="/about.html?intent=inquiry&amp;topic=community-boards#fbmessage">Ask a research question</a>
      </section>
    </div>

    <section class="start-records" aria-labelledby="start-records-title">
      <h2 id="start-records-title"><a href="/browse/">CityScroll Data Hub</a></h2>
      <p>The hub links public records from many city sources. Its coverage is wider than the City Record alone. Open a record. Follow what it connects to. Then see what you can do next.</p>
      <ul>
        <li><a href="/browse/exams/">Browse civil service exams</a></li>
        <li><a href="/browse/meetings/">Browse government meetings, including community boards</a></li>
      </ul>
      <p><a href="/guide/reference/sources-and-coverage/">See where these records come from</a></p>
    </section>

    <section class="start-beta" aria-labelledby="start-beta-title">
      <h2 id="start-beta-title">Help shape WinCityWork</h2>
      <a href="/about.html?intent=beta#fbmessage">Join as a beta tester</a>
    </section>
  </main>
</body>
</html>
`;

export function handleStartHomepage(request) {
  return new Response(request?.method === "HEAD" ? null : START_HOMEPAGE_HTML, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=300",
    },
  });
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
