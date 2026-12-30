#!/usr/bin/env node
/**
 * Build the public guide documents from their tracked Markdown sources.
 *
 * Sources:   site/guide/_home.md, site/guide/_articles/*.md
 * Outputs:   site/guide/index.html, site/guide/<section>/<slug>/index.html
 *
 * The outputs are tracked, the same way the Following document is, so a reviewer
 * sees the rendered result of a prose change in the diff. `--check` fails when a
 * tracked document no longer matches its source.
 *
 * Nothing here reads a clock. Every date on a guide page comes from a
 * `last_reviewed` field an editor wrote after checking the article against the
 * live site, so rebuilding unchanged sources rewrites nothing.
 *
 *   node tools/build_guide_documents.mjs
 *   node tools/build_guide_documents.mjs --check
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

import { entityPivotRouteStatus } from "../site/edge_summary.mjs";
import { parseGuideArticle, parseGuideHome, GuideSourceError } from "../site/guide_article_source.mjs";
import {
  GUIDE_SOURCE_COVERAGE_INCLUDE,
  GuideSourceCoverageError,
  guideSourceCoverageTable,
} from "../site/guide_source_coverage.mjs";
import { renderGuideArticle, renderGuideHome, GUIDE_HOME_URL } from "../site/guide_view.mjs";
import { loadGuideCatalog, guideTranslator, markGuideSourceLanguage, guideUnitIsSourceOnly } from "./guide_translation_catalog.mjs";
import { renderDocumentLanguage } from "../site/civic_document_chrome.mjs";
import { guideDocumentHref } from "../site/guide_navigation.mjs";
import { ROUTE_INVENTORY } from "./pages_route_parity.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SITE = join(ROOT, "site");
const GUIDE = join(SITE, "guide");
const HOME_SOURCE = join(GUIDE, "_home.md");
const ARTICLE_DIR = join(GUIDE, "_articles");
const SOURCE_CONTRACTS = join(SITE, "data", "source_contracts.json");

/**
 * Tables an owner generates, which an article places with a `::: <name>` line.
 * Reading the registry here keeps `site/guide_source_coverage.mjs` a pure function
 * of it, and keeps the reference page from carrying a second copy of the inventory.
 */
function generatedTables() {
  return {
    [GUIDE_SOURCE_COVERAGE_INCLUDE]: guideSourceCoverageTable(
      JSON.parse(readFileSync(SOURCE_CONTRACTS, "utf8")),
    ),
  };
}

/**
 * Routes another owner serves. The public route inventory covers the routes the
 * deploy parity sweep probes; a tracked or already-materialized document under
 * site/ covers the rest (the search document, for one, is a real route that is
 * deliberately absent from the sitemap the inventory mirrors).
 */
const SERVED_ROUTES = new Set(ROUTE_INVENTORY.map((route) => route.path));

const WORKER_SERVED_ROUTES = new Set(["/account"]);

// The public site build writes the application document at /app/; it has no
// source directory of its own in the working copy.
const BUILD_SERVED_ROUTES = new Set(["/app", "/app/"]);

// Same-origin addresses served outside this repository. Links stay; this build
// does not read a local copy or its anchors.
const EXTERNAL_SAME_ORIGIN_ROUTES = new Set([
  "/about",
  "/about.html",
  "/about/",
  "/privacy",
  "/privacy.html",
  "/standards",
  "/standards.html",
  "/changelog",
  "/changelog.html",
]);

function servedFromSiteTree(path) {
  if (WORKER_SERVED_ROUTES.has(path) || BUILD_SERVED_ROUTES.has(path) || EXTERNAL_SAME_ORIGIN_ROUTES.has(path)) return true;
  const relative = path.replace(/^\/+/, "");
  if (!relative) return true;
  return (
    existsSync(join(SITE, relative)) ||
    existsSync(join(SITE, `${relative}.html`)) ||
    existsSync(join(SITE, relative, "index.html"))
  );
}

/**
 * A link to one civic record — a notice, an organisation, an exam — cannot be
 * checked against the tree, because those documents are materialized at deploy
 * time from rolling publisher data rather than tracked here. Requiring one to be
 * present would either fail every worked example or make the build depend on a
 * record still being in the publisher's window, which the repository's own
 * invariant forbids.
 *
 * So the shape is checked instead, against the closed route inventory the edge
 * surfaces already use: a mistyped family still fails the build, and that a
 * particular record is live is proved where it belongs, by loading it — see
 * docs/evidence/public-user-guide/.
 */
function servedAsRecordDocument(href) {
  return entityPivotRouteStatus(href).verified;
}

function outputPathFor(url) {
  return join(SITE, `${url.replace(/^\/+|\/+$/g, "")}/index.html`);
}

/**
 * Reading order inside a section, which is the order the article ids give: the
 * explanation of what a record is comes before the one about how records connect.
 * Sorting by file name would order a section alphabetically, which is no order at
 * all to a reader. An id the pattern does not recognise sorts after the ones it
 * does, by its own text, rather than silently jumping the queue.
 */
function byReadingOrder(left, right) {
  const parse = (id) => /^([A-Z]+)(\d+)$/.exec(id);
  const [a, b] = [parse(left.id), parse(right.id)];
  if (a && b) return a[1].localeCompare(b[1]) || Number(a[2]) - Number(b[2]);
  if (a) return -1;
  if (b) return 1;
  return left.id.localeCompare(right.id);
}

export function loadGuide({ translate = value => value, locale = "en" } = {}) {
  const home = parseGuideHome("site/guide/_home.md", readFileSync(HOME_SOURCE, "utf8"), { translate });
  const includes = generatedTables();
  const articles = readdirSync(ARTICLE_DIR)
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => parseGuideArticle(`site/guide/_articles/${name}`, readFileSync(join(ARTICLE_DIR, name), "utf8"), {
      ...includes, translate, figures: loadGuideFigures(name.replace(/\.md$/, ""), locale),
    }))
    .sort(byReadingOrder);

  const seen = new Map();
  for (const article of articles) {
    for (const key of [article.id, article.url]) {
      if (seen.has(key)) throw new GuideSourceError(`two guide articles share ${JSON.stringify(key)}`);
      seen.set(key, article);
    }
  }
  const languages = loadGuideCatalog().SHIPPING_LANGS;
  for (const article of articles) {
    article.depends_on = [...new Set([...article.depends_on,
      `site/guide/_articles/${article.url.split("/").filter(Boolean).at(-1)}.md`,
      "site/guide/_home.md", "site/i18n.js", "site/i18n/glossary.json", "tools/guide_translation_catalog.mjs",
      ...languages.map(language => `site/i18n/lang/${language}.js`),
    ])];
  }
  return { home, articles };
}

/** Validate actual PNG bytes against the per-article public capture receipt. */
export function loadGuideFigures(slug, locale = "en") {
  const path = join(SITE, "media", "guide", slug, "receipt.json");
  if (!existsSync(path)) return {};
  const receipt = JSON.parse(readFileSync(path, "utf8"));
  if (receipt.schema !== "cityscroll.guide-captures.v1" || !receipt.figures) {
    throw new GuideSourceError(`invalid guide capture receipt: ${slug}`);
  }
  const languages = loadGuideCatalog().LANG_META;
  const figures = Object.fromEntries(Object.entries(receipt.figures).map(([id, figure]) => {
    const selected = figure.locales?.[locale] || figure;
    return [id, {...selected, localeLabel: languages[selected.locale]?.label}];
  }));
  for (const [id, figure] of Object.entries(figures)) {
    for (const variant of ["mobile", "desktop"]) {
      const asset = figure[variant];
      if (!asset || !new RegExp(`^/media/guide/${slug}/(?:[a-z]{2}/|zh-Hans/)?[a-z0-9-]+\\.png$`).test(asset.src)) {
        throw new GuideSourceError(`${slug}/${id}: invalid ${variant} asset path`);
      }
      const bytes = readFileSync(join(SITE, asset.src));
      if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
          || bytes.readUInt32BE(16) !== asset.width || bytes.readUInt32BE(20) !== asset.height
          || createHash("sha256").update(bytes).digest("hex") !== asset.sha256) {
        throw new GuideSourceError(`${slug}/${id}: PNG dimensions or digest do not match ${variant}`);
      }
      if (!/^\d{4}-\d{2}-\d{2}T/.test(asset.captured_at)
          || !/^[a-f0-9]{40}$/.test(asset.revision) || !asset.route?.startsWith("/")
          || !Array.isArray(asset.redactions) || !asset.viewport?.width) {
        throw new GuideSourceError(`${slug}/${id}: missing capture provenance`);
      }
    }
  }
  return figures;
}

function documentPathFor(route) {
  const relative = route === GUIDE_HOME_URL ? "guide" : route.replace(/^\/+|\/+$/g, "");
  return `site/${relative}/index.html`;
}

/** Every `id` and `name` a document offers as a link target. */
function anchorsIn(html) {
  const anchors = new Set();
  for (const match of html.matchAll(/\b(?:id|name)="([^"]+)"/g)) anchors.add(match[1]);
  return anchors;
}

/**
 * Resolve a route to the anchors a reader would find there. A guide page this build
 * writes is read from the build; anything else is read from the tracked site tree.
 * A route served by another owner that is not materialized in the working copy
 * returns null, meaning "cannot be checked here" rather than "broken".
 */
function anchorsForRoute(route, rendered) {
  const fromBuild = rendered.get(documentPathFor(route));
  if (fromBuild !== undefined) return anchorsIn(fromBuild);
  const relative = route.replace(/^\/+/, "");
  for (const candidate of [join(SITE, relative), join(SITE, relative, "index.html")]) {
    if (existsSync(candidate) && !candidate.endsWith("/")) {
      try {
        return anchorsIn(readFileSync(candidate, "utf8"));
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * Every internal link on a guide page must resolve: to another guide page this
 * build writes, to a route the site's own inventory says is served, or to a
 * published record document whose family the closed route inventory recognizes.
 * An article that links somewhere else is a broken promise to a reader, so it
 * fails the build.
 *
 * A fragment is checked the same way. An anchor is the part of a link a reader
 * notices when it breaks — they land at the top of a long page with no idea which
 * paragraph they were sent to — and a rename elsewhere in the site breaks one
 * silently. Where the target document can be read here, its `#fragment` must
 * exist in it; where the target is served by another owner and is not in the
 * working copy, the fragment is left unchecked rather than guessed at.
 */
export function internalLinkFailures(documents, articles) {
  const guideRoutes = new Set([GUIDE_HOME_URL, ...articles.map((article) => article.url)]);
  const rendered = new Map(documents);
  const failures = [];
  for (const [name, html] of documents) {
    const own = anchorsIn(html);
    for (const match of html.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g)) {
      const href = match[1];
      if (href.startsWith("#")) {
        const fragment = decodeURIComponent(href.slice(1));
        if (fragment && !own.has(fragment)) {
          failures.push(`${name}: link ${href} points at no anchor on this page`);
        }
        continue;
      }
      if (!href.startsWith("/")) continue;
      const path = href.split(/[?#]/)[0];
      const servedHere = guideRoutes.has(path) || SERVED_ROUTES.has(path) || servedFromSiteTree(path);
      if (!servedHere) {
        // A published record document is served by another owner and is not in
        // the working copy, so it resolves but its anchors cannot be read here.
        if (servedAsRecordDocument(href)) continue;
        failures.push(`${name}: link ${href} does not resolve to a guide page, a served route, or a published record document`);
        continue;
      }
      const hash = href.includes("#") ? decodeURIComponent(href.slice(href.indexOf("#") + 1)) : "";
      if (!hash) continue;
      const anchors = anchorsForRoute(path, rendered);
      if (anchors && !anchors.has(hash)) {
        failures.push(`${name}: link ${href} points at no anchor on ${path}`);
      }
    }
  }
  return failures;
}

/** Extract the exact sentence templates used by the renderer, for catalog drafting. */
export function guideTranslationUnits(catalog = loadGuideCatalog()) {
  const translate = guideTranslator(catalog);
  const { home, articles } = loadGuide({ translate });
  renderGuideHome(home, articles, { translate });
  for (const article of articles) renderGuideArticle(article, { translate });
  return translate.units;
}

// Where the footer leaves room for the language control. It is filled in after
// the page's own links are localized, because its links each keep their language.
const LANGUAGE_CONTROL_SLOT = '<!--guide-language-->';

// Each translation is its own address, so without script the same footer control
// is a list of links; guide_navigation.mjs opens the same address from the select.
function guideLanguageControl(route, locale, catalog, locales) {
  const links = locales.map(lang => {
      const href = guideDocumentHref(route, lang) + (lang === 'en' ? '?lang=en' : '');
      return `<a href="${href}" lang="${lang}" hreflang="${lang}" dir="${catalog.LANG_META[lang].dir}" data-guide-language="${lang}"${lang === locale ? ' aria-current="true"' : ''}>${catalog.LANG_META[lang].label}</a>`;
    }).join('');
  return renderDocumentLanguage({
    languages: locales,
    current: locale,
    translate: () => catalog.STRINGS[locale].lang_switcher_label,
    after: `<noscript><span class="guide-languages">${links}</span></noscript>`,
  });
}

function localizedDocument(html, route, locale, catalog, units, locales) {
  const rewritten = html.replace(/href="(\/(?!\/)[^"]*)"/g, (whole, href) => {
    if (href.startsWith('/media/') || href.startsWith('/guide.css') || !href.includes('/')) return whole;
    if (href.startsWith('/guide/')) return `href="${guideDocumentHref(href, locale)}"`;
    if (locale === 'en' || /\.(?:css|js|mjs)(?:\?|$)/.test(href)) return whole;
    const target = new URL(href.replaceAll('&amp;', '&'), 'https://cityscroll.org');
    target.searchParams.set('lang', locale);
    return `href="${(target.pathname + target.search + target.hash).replaceAll('&', '&amp;')}"`;
  });
  const notice = locale === 'en' ? '' : `<p class="guide-notice" data-guide-translation-state="${catalog.I18N_PROVENANCE[locale].state}">${catalog.STRINGS[locale].mt_disclaimer}</p>`;
  const result = rewritten.replace(LANGUAGE_CONTROL_SLOT, () => guideLanguageControl(route, locale, catalog, locales))
    .replace('  <header class="node-hero', notice + '\n  <header class="node-hero')
    .replace(`href="https://cityscroll.org${route}"`, `href="https://cityscroll.org${guideDocumentHref(route, locale)}"`);
  return locale === 'en' ? result : markGuideSourceLanguage(result, units);
}

export function renderGuideDocuments({ catalog = loadGuideCatalog(), locales = ['en', ...catalog.SHIPPING_LANGS] } = {}) {
  const documents = new Map();
  const allArticles = [];
  for (const locale of locales) {
    const translate = guideTranslator(catalog, locale);
    const { home, articles } = loadGuide({ translate, locale });
    const options = { translate, locale, dir: catalog.LANG_META[locale].dir, languageControl: LANGUAGE_CONTROL_SLOT };
    for (const [route, html] of [[GUIDE_HOME_URL, renderGuideHome(home, articles, options)],
      ...articles.map(article => [article.url, renderGuideArticle(article, options)])]) {
      documents.set(outputPathFor(guideDocumentHref(route, locale)), localizedDocument(html, route, locale, catalog, translate.units, locales));
    }
    allArticles.push({ url: guideDocumentHref(GUIDE_HOME_URL, locale) });
    allArticles.push(...articles.map(article => ({ ...article, url: guideDocumentHref(article.url, locale) })));
  }
  const failures = internalLinkFailures(
    [...documents].map(([path, html]) => [path.slice(ROOT.length + 1), html]), allArticles,
  );
  if (failures.length) throw new GuideSourceError(failures.join("\n"));
  return documents;
}

/** Per-document completeness uses the same strict translator as the build. */
export function guideCoverageMatrix(catalog = loadGuideCatalog()) {
  const rows = [];
  const tables = generatedTables();
  for (const locale of ['en', ...catalog.SHIPPING_LANGS]) {
    for (const name of readdirSync(ARTICLE_DIR).filter(name => name.endsWith('.md')).sort()) {
      const translate = guideTranslator(catalog, locale);
      const source = readFileSync(join(ARTICLE_DIR, name), 'utf8');
      let article, failure = null;
      try {
        article = parseGuideArticle(`site/guide/_articles/${name}`, source, {
          ...tables, translate, figures: loadGuideFigures(name.replace(/\.md$/, ''), locale),
        });
        renderGuideArticle(article, {translate, locale, dir: catalog.LANG_META[locale].dir});
      } catch (error) { failure = error.message; }
      const units = [...translate.units.values()];
      rows.push({article: name.replace(/\.md$/, ''), locale,
        status: failure ? 'incomplete' : 'complete',
        source_sha256: createHash('sha256').update(source).digest('hex'),
        required_segments: units.filter(unit => !guideUnitIsSourceOnly(unit)).length,
        intentional_source_segments: units.filter(guideUnitIsSourceOnly).length,
        ...(failure ? {failure} : {}),
      });
    }
  }
  return {schema: 'cityscroll.guide-language-coverage.v1',
    rule: 'Every paragraph, heading, list item, table cell, caption, alt text and navigation label must resolve in the product dictionary. Missing or copied English prose is incomplete. Bound UI controls, official names, identifiers, dates and URLs are intentional source content.',
    editorial_review: 'Machine checks do not advance article dates or locale editorial provenance.', rows};
}

function main(argv) {
  if (argv.includes('--extract')) {
    process.stdout.write(JSON.stringify([...guideTranslationUnits().values()], null, 2) + '\n');
    return 0;
  }
  const check = argv.includes("--check");
  let documents;
  try {
    documents = renderGuideDocuments();
    const coverage = guideCoverageMatrix();
    const incomplete = coverage.rows.filter(row => row.status !== 'complete');
    if (incomplete.length) throw new GuideSourceError(`${incomplete.length} incomplete article-language pairs`);
  } catch (error) {
    if (!(error instanceof GuideSourceError) && !(error instanceof GuideSourceCoverageError)) throw error;
    console.error(error.message);
    return 1;
  }

  const pageCount = [...documents.keys()].filter(path => path.endsWith(".html")).length;
  const stale = [];
  for (const [path, html] of documents) {
    const current = existsSync(path) ? readFileSync(path, "utf8") : null;
    if (current === html) continue;
    stale.push(path.slice(ROOT.length + 1));
    if (check) continue;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, html);
  }

  if (check) {
    if (stale.length) {
      console.error(`Guide documents are stale: ${stale.join(", ")}`);
      console.error("Run: node tools/build_guide_documents.mjs");
      return 1;
    }
    console.log(`Guide documents ok (${pageCount} pages; coverage current)`);
    return 0;
  }
  console.log(stale.length ? `wrote ${stale.join(", ")}` : `Guide documents unchanged (${pageCount} pages; coverage current)`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main(process.argv.slice(2)));
}
