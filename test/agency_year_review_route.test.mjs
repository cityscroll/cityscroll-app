import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import test from 'node:test';

import { resolveAnalyticsSurface } from '../site/analytics_surface_taxonomy.mjs';
import edge from '../site/pages_edge.mjs';

const CANONICAL = '/agencies/youth-and-community-development/2026-year-in-review/';
const NOTICE_ID = '20260702001';
const HEADLINE = 'DYCD announced more in awards than in any year on record.';
// Same uncompressed document ceiling the other standalone civic documents use.
const PAGE_WEIGHT_BYTES = 35 * 1024;

function fact(value, extras = {}) {
  const notices = extras.request_ids || [NOTICE_ID];
  return {
    value,
    reason: null,
    rule: 'Counted from the printed notices.',
    rule_id: extras.rule_id || 'rule',
    checks: 'notices',
    request_ids: notices,
    count: extras.count ?? notices.length,
    source_read_on: '2026-12-23',
    ...extras.fields,
  };
}

function agency(year, id, name) {
  return {
    agency_id: id,
    agency_name: name,
    notices: { ...fact(12, { rule_id: 'agency_notices', count: 12, fields: { year } }), prior_year: fact(8, { fields: { year: year - 1 } }), history: [] },
    awards: { ...fact(40, { rule_id: 'agency_awards', count: 40, fields: { year } }), prior_year: fact(30, { fields: { year: year - 1 } }), history: [] },
    printed_award_total: {
      ...fact(9000000, { rule_id: 'printed_award_total', count: 40, fields: { year } }),
      prior_year: fact(4000000, { fields: { year: year - 1 } }),
      history: [
        fact(1000000, { fields: { year: 2018 } }),
        fact(4000000, { fields: { year: year - 1 } }),
        fact(9000000, { fields: { year } }),
      ],
    },
    record: { printed_award_total: fact(null, { rule_id: 'record_printed_award_total', count: 0, request_ids: [], fields: { flag: 'none', year: null } }) },
    award_notice_share: fact({ numerator: 10, denominator: 31 }, { rule_id: 'award_notice_share', count: 40 }),
    award_money_share: fact({ numerator: 2, denominator: 3 }, { rule_id: 'award_money_share', count: 2 }),
    rank_by_award_money: fact(2, { rule_id: 'rank_by_award_money', count: 1 }),
    busiest_day: fact({ date: `${year}-06-04`, notices: 4 }, { rule_id: 'busiest_day', count: 4, request_ids: [NOTICE_ID, '20260626015'], fields: { date: `${year}-06-04` } }),
    distinguishing_word: fact('YOUTH', { rule_id: 'distinguishing_word', count: 12, fields: { this_year_titles: 12, prior_three_year_average: { numerator: 3, denominator: 3 }, no_earlier_use: false } }),
    largest_award: fact(500000, { rule_id: 'largest_award', count: 1 }),
    median_award: fact(25000, { rule_id: 'median_award', count: 4 }),
    vendors_for_half_the_money: fact(3, { rule_id: 'vendors_for_half_the_money', count: 3 }),
    vendors_new_to_agency: fact([], { rule_id: 'vendors_new_to_agency', count: 0, request_ids: [] }),
    vendor_most_years: fact(null, { rule_id: 'vendor_most_years', count: 0, request_ids: [] }),
    vendor_longest_absence: fact(null, { rule_id: 'vendor_longest_absence', count: 0, request_ids: [] }),
    competitive_sealed_bids: fact(4, { rule_id: 'competitive_sealed_bids', count: 4 }),
    competitive_sealed_proposals: fact(2, { rule_id: 'competitive_sealed_proposals', count: 2 }),
    bid_resolution: null,
  };
}

function published(year, rows) {
  const agencies = rows.map(([id, name]) => agency(year, id, name));
  const index = {
    schema: 'cityscroll.agency_year_index.v1',
    year,
    status: 'open',
    open_until: `${year + 1}-01-31`,
    read_through: '2026-12-23',
    agencies,
  };
  const files = new Map();
  files.set(`/data/agency-year-in-review/${year}.json`, JSON.stringify(index));
  for (const row of agencies) {
    files.set(`/data/agency-year-in-review/${year}/${row.agency_id}.json`, JSON.stringify({
      schema: 'cityscroll.agency_year_object.v1',
      year,
      status: 'open',
      open_until: `${year + 1}-01-31`,
      read_through: '2026-12-23',
      agency: row,
    }));
  }
  return files;
}

function assetEnv() {
  const files = new Map([
    ...published(2026, [
      ['youth-and-community-development', 'Youth and Community Development'],
      ['parks-and-recreation', 'Parks and Recreation'],
    ]),
    ...published(2025, [
      ['youth-and-community-development', 'Youth and Community Development'],
      ['parks-and-recreation', 'Parks and Recreation'],
    ]),
  ]);
  return {
    ASSETS: {
      async fetch(request) {
        const path = new URL(request.url).pathname;
        const body = files.get(path);
        if (!body) return new Response('missing', { status: 404, headers: { 'content-type': 'text/plain' } });
        return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
      },
    },
  };
}

async function get(path) {
  return edge.fetch(new Request(`https://cityscroll.org${path}`), assetEnv(), {});
}

test('the canonical agency year address serves the article without a script', async () => {
  const response = await get(CANONICAL);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, new RegExp(`<title>${HEADLINE} · CityScroll</title>`));
  assert.match(html, new RegExp(`<h1>${HEADLINE}</h1>`));
  assert.match(html, /name="robots" content="noindex"/);
  assert.match(html, new RegExp(`property="og:title" content="${HEADLINE}"`));
  assert.match(html, new RegExp(`property="og:description" content="${HEADLINE}"`));
  assert.match(html, new RegExp(`rel="canonical" href="https://cityscroll.org${CANONICAL}"`));
  assert.match(html, new RegExp(`href="/notices/${NOTICE_ID}"`));
  assert.match(html, /href="\/agencies\/youth-and-community-development\/2025-year-in-review\/"/);
  assert.match(html, /href="\/agencies\/parks-and-recreation\/2026-year-in-review\/"/);
  assert.equal(/<script\b/i.test(html), false);
  assert.ok(Buffer.byteLength(html) <= PAGE_WEIGHT_BYTES, `html bytes ${Buffer.byteLength(html)}`);
  assert.ok(gzipSync(html).length <= PAGE_WEIGHT_BYTES);
});

test('short agency names redirect permanently to the reviewed canonical address', async () => {
  for (const path of [
    '/agency/dycd/2026-year-in-review/',
    '/agencies/dycd/2026-year-in-review/',
    '/agency/dycd/2026-year-in-review',
  ]) {
    const response = await get(path);
    assert.equal(response.status, 308, path);
    assert.equal(response.headers.get('location'), `https://cityscroll.org${CANONICAL}`, path);
  }
  const bare = await get('/agencies/youth-and-community-development/2026-year-in-review');
  assert.equal(bare.status, 301);
  assert.equal(bare.headers.get('location'), `https://cityscroll.org${CANONICAL}`);
});

test('an unknown agency or year is a normal not-found page', async () => {
  for (const path of [
    '/agencies/not-a-city-agency/2026-year-in-review/',
    '/agency/not-a-city-agency/2026-year-in-review/',
    '/agencies/youth-and-community-development/1999-year-in-review/',
    '/agencies/youth-and-community-development/2024-year-in-review/',
  ]) {
    const response = await get(path);
    assert.equal(response.status, 404, path);
    const html = await response.text();
    assert.match(html, /<h1>Page not found<\/h1>/, path);
    assert.equal(/missing|unavailable|coming soon/i.test(html), false, path);
  }
});

test('a one-level agency path stays the agency surface, and a year article does not', () => {
  assert.equal(resolveAnalyticsSurface('/agencies/youth-and-community-development').surface, 'agency');
  assert.equal(resolveAnalyticsSurface('/agencies/youth-and-community-development/2026-year-in-review').surface, null);
  assert.equal(resolveAnalyticsSurface('/agency/dycd/2026-year-in-review').surface, null);
  assert.equal(resolveAnalyticsSurface('/agencies/a/b').surface, null);
});

test('the year article is unlisted and the short form reaches the worker', () => {
  const routes = JSON.parse(readFileSync(new URL('../site/_routes.json', import.meta.url), 'utf8'));
  assert.ok(routes.include.includes('/agencies/*'));
  assert.ok(routes.include.includes('/agency/*'));
  const sitemap = readFileSync(new URL('../site/sitemap.xml', import.meta.url), 'utf8');
  assert.equal(sitemap.includes('year-in-review'), false);
  const css = readFileSync(new URL('../site/agency_year_review.css', import.meta.url), 'utf8');
  assert.match(css, /@media print/);
  assert.match(css, /color:\s*#000/);
  assert.match(css, /year-review-panel[\s\S]*display:\s*none/);
});

// Counted from where this checkout left main, not from main's tip: a file main
// deleted after that point is still in this tree but was not added by it.
function siteFilesAdded(cwd) {
  const base = spawnSync('git', ['merge-base', 'HEAD', 'origin/main'], { cwd, encoding: 'utf8' });
  assert.equal(base.status, 0, base.stderr);
  const added = spawnSync('git', ['diff', '--name-only', '--diff-filter=A', base.stdout.trim(), '--', 'site'], { cwd, encoding: 'utf8' });
  assert.equal(added.status, 0, added.stderr);
  return added.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
}

test('the deploy set does not gain more than five site files', () => {
  const files = siteFilesAdded(undefined);
  assert.ok(files.length <= 5, files.join('\n'));
});

test('site files that main deleted after this branch began are not counted as added', (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'deploy-set-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => {
    const run = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim();
  };
  git('init', '-q', '-b', 'main');
  mkdirSync(path.join(repo, 'site/app'), { recursive: true });
  for (const name of ['a', 'b', 'c', 'd', 'e', 'f']) writeFileSync(path.join(repo, `site/app/${name}.mjs`), `${name}\n`);
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  git('rm', '-q', '-r', 'site/app');
  git('commit', '-q', '-m', 'main removes the modules');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('checkout', '-q', '--detach', base);
  writeFileSync(path.join(repo, 'site/new.html'), 'new\n');
  git('add', 'site/new.html');
  git('commit', '-q', '-m', 'branch adds one file');
  assert.deepEqual(siteFilesAdded(repo), ['site/new.html']);
});

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

const siteRoot = path.resolve(fileURLToPath(new URL('../site/', import.meta.url)));

function siteFile(pathname) {
  const relative = String(pathname || '').replace(/^\/+/, '');
  if (!relative || relative.split('/').includes('..')) return null;
  const full = path.resolve(siteRoot, relative);
  if (full !== siteRoot && !full.startsWith(`${siteRoot}${path.sep}`)) return null;
  try { return readFileSync(full); } catch { return null; }
}

test('a reader can open DYCD 2026, three figures, a notice, and 2025, at both widths', { timeout: 120000 }, async () => {
  const env = assetEnv();
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input?.url || input || '');
    if (url.startsWith('https://api.cityscroll.org/notice')) {
      return new Response(JSON.stringify({
        row: {
          request_id: NOTICE_ID,
          short_title: 'Youth program award',
          agency_name: 'Youth and Community Development',
          type_of_notice_description: 'Award',
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.startsWith('https://data.cityofnewyork.us/')) {
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return previousFetch(input, init);
  };
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url, 'https://cityscroll.org').pathname;
    if (/\.(?:css|svg|woff2?)$/i.test(pathname)) {
      const file = siteFile(pathname);
      if (file) {
        const type = pathname.endsWith('.css') ? 'text/css; charset=utf-8' : 'application/octet-stream';
        res.writeHead(200, { 'content-type': type });
        res.end(req.method === 'HEAD' ? undefined : file);
        return;
      }
    }
    const request = new Request(`https://cityscroll.org${req.url}`);
    const response = await edge.fetch(request, env, {});
    const headers = {};
    response.headers.forEach((value, key) => {
      if (key === 'content-encoding' || key === 'transfer-encoding') return;
      headers[key] = value;
    });
    const body = Buffer.from(await response.arrayBuffer());
    res.writeHead(response.status, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
  });
  const port = await listen(server);
  const program = `
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright
base = "http://127.0.0.1:${port}"
headline = ${JSON.stringify(HEADLINE)}
canonical = ${JSON.stringify(CANONICAL)}
notice = ${JSON.stringify(`/notices/${NOTICE_ID}`)}
with sync_playwright() as p:
    browser = p.chromium.launch()
    try:
        for width in (1280, 390):
            page = browser.new_page(viewport={"width": width, "height": 900})
            response = page.goto(base + canonical, wait_until="domcontentloaded")
            assert response.status == 200, (width, response.status)
            assert headline in page.locator("h1").inner_text()
            links = page.locator("article a[href^='#yr-']")
            assert links.count() >= 3
            for index in range(3):
                # The open counting-rule panel is fixed over the article. On a
                # narrow viewport it covers the next figure, so Enter never
                # reaches that link. A reader closes the panel first.
                open_panel = page.locator(".year-review-panel:target")
                if open_panel.count():
                    open_panel.locator("a[href='#main']").click()
                    open_panel.wait_for(state="hidden")
                link = links.nth(index)
                href = link.get_attribute("href")
                link.scroll_into_view_if_needed()
                link.focus()
                link.press("Enter")
                page.locator(href).wait_for(state="visible")
            box = page.evaluate("() => ({scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth})")
            assert box["scroll"] <= box["client"] + 1, (width, box)
            page.emulate_media(media="print")
            color = page.locator("article h1").evaluate("el => getComputedStyle(el).color")
            assert color in ("rgb(0, 0, 0)", "rgba(0, 0, 0, 1)"), color
            hidden = page.locator(".year-review-panel ol").evaluate_all("els => els.map(el => getComputedStyle(el).display)")
            assert hidden and all(value == "none" for value in hidden), hidden
            page.emulate_media(media="screen")
            if width == 1280:
                page.locator("a[href='/agencies/youth-and-community-development/2025-year-in-review/']").click()
                page.wait_for_url("**/2025-year-in-review/")
                page.go_back(wait_until="domcontentloaded")
                assert urlparse(page.url).path.endswith("/2026-year-in-review/")
                followed = page.request.get(base + notice)
                assert followed.status == 200, followed.status
            page.close()
    finally:
        browser.close()
`;
  try {
    const run = await new Promise((resolve, reject) => {
      const child = spawn('python3', ['-c', program]);
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });
    assert.equal(run.status, 0, `${run.stdout || ''}\n${run.stderr || ''}`);
  } finally {
    globalThis.fetch = previousFetch;
    await new Promise((resolve) => server.close(resolve));
  }
});
