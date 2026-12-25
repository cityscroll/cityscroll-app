import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import edge from '../site/pages_edge.mjs';
import {
  cityYearReviewPath,
  loadCityYearReview,
  reviewedAgencyId,
} from '../site/agency_year_review.mjs';
import { edgeRequestKind } from '../site/pages_edge.mjs';

const YEAR = 2025;
const CITY_PATH = `/agencies/${YEAR}-year-in-review/`;
const INDEX_PATH = `/data/agency-year-in-review/${YEAR}.json`;
const INDEX_URL = `https://cityscroll.org${INDEX_PATH}`;
const BUILD_COMMIT = `${'0123456789abcdef'}${'0123456789abcdef'}${'01234567'}`;
const READ_ON = '2026-12-23';
const READ_ON_TEXT = 'December 23, 2026';

function fact(value, extras = {}) {
  const notices = extras.request_ids || (value == null ? [] : ['n1']);
  return {
    value,
    reason: value == null ? 'absent' : null,
    rule: extras.rule || 'Counted from the printed notices.',
    rule_id: extras.rule_id || 'rule',
    checks: 'notices',
    request_ids: notices,
    count: extras.count ?? notices.length,
    source_read_on: READ_ON,
    ...extras.fields,
  };
}

function newcomers(count) {
  return Array.from({ length: count }, (_unused, index) => ({
    vendor: `NEWCOMER ${index + 1} LLC`,
    name_withheld: false,
    count: 1,
    amount: 10000,
  }));
}

function moneySeries(year, total, priorTotal) {
  const current = fact(total, { rule_id: 'printed_award_total', count: 40, fields: { year } });
  const prior = fact(priorTotal, { rule_id: 'printed_award_total', count: 30, fields: { year: year - 1 } });
  return { ...current, prior_year: prior, history: [prior, current] };
}

function agency(spec) {
  const year = spec.year ?? YEAR;
  return {
    agency_id: spec.id,
    agency_name: spec.name,
    notices: { ...fact(spec.notices ?? 60, { rule_id: 'agency_notices', count: spec.notices ?? 60, fields: { year } }), prior_year: fact(50, { fields: { year: year - 1 } }), history: [] },
    awards: { ...fact(spec.awards ?? 45, { rule_id: 'agency_awards', count: spec.awards ?? 45, fields: { year } }), prior_year: fact(40, { fields: { year: year - 1 } }), history: [] },
    printed_award_total: moneySeries(year, spec.total, spec.priorTotal ?? Math.round(spec.total * 0.8)),
    record: { printed_award_total: fact(spec.recordYear ?? null, { rule_id: 'record_printed_award_total', count: 0, request_ids: [], fields: { flag: spec.recordYear == null ? 'none' : null, year: spec.recordYear ?? null } }) },
    award_notice_share: fact({ numerator: 1, denominator: 9 }, { rule_id: 'award_notice_share', count: 4 }),
    award_money_share: fact({ numerator: 1, denominator: 9 }, { rule_id: 'award_money_share', count: 2 }),
    rank_by_award_money: fact(spec.rank ?? 3, { rule_id: 'rank_by_award_money', count: 1 }),
    busiest_day: fact(spec.busiest ?? null, { rule_id: 'busiest_day', count: spec.busiest?.notices ?? 0, fields: spec.busiest ? { date: spec.busiest.date } : {} }),
    distinguishing_word: fact(null, { rule_id: 'distinguishing_word', count: 0, request_ids: [] }),
    largest_award: fact(spec.largest ?? 1000000, { rule_id: 'largest_award', count: 1 }),
    median_award: fact(spec.median ?? null, { rule_id: 'median_award', count: 4 }),
    vendors_for_half_the_money: fact(spec.half ?? null, { rule_id: 'vendors_for_half_the_money', count: spec.half ?? 0 }),
    vendors_new_to_agency: fact(newcomers(spec.fresh ?? 0), {
      rule_id: 'vendors_new_to_agency',
      count: spec.fresh ?? 0,
      fields: { vendor_total: spec.vendorTotal ?? 0 },
    }),
    vendor_most_years: fact(null, { rule_id: 'vendor_most_years', count: 0, request_ids: [] }),
    vendor_longest_absence: fact(spec.absence ?? null, { rule_id: 'vendor_longest_absence', count: spec.absence ? 1 : 0, request_ids: spec.absence ? ['back-1'] : [] }),
    competitive_sealed_bids: fact(2, { rule_id: 'competitive_sealed_bids', count: 2 }),
    competitive_sealed_proposals: fact(1, { rule_id: 'competitive_sealed_proposals', count: 1 }),
    mwbe_noncompetitive_small_purchases: fact(spec.mwbe ?? null, { rule_id: 'mwbe_noncompetitive_small_purchases', count: spec.mwbe ?? 0 }),
    mwbe_noncompetitive_small_purchase_total: fact(spec.mwbeTotal ?? null, { rule_id: 'mwbe_noncompetitive_small_purchase_total', count: spec.mwbe ?? 0 }),
    bid_resolution: {
      match_rate: fact({ numerator: 8, denominator: 10 }, { rule_id: 'match_rate', count: 10 }),
      prior_year_open_answered: fact(spec.answered ?? 4, { rule_id: 'prior_year_open_answered', count: spec.answered ?? 4 }),
      prior_year_open_unanswered: fact(spec.unanswered ?? 2, { rule_id: 'prior_year_open_unanswered', count: spec.unanswered ?? 2 }),
      this_year_unanswered: fact(3, { rule_id: 'this_year_unanswered', count: 3 }),
      wait_to_award: fact(spec.wait ?? null, {
        rule_id: 'wait_to_award',
        rule: 'The middle wait in days from a matched bid to its award.',
        count: 10,
      }),
    },
  };
}

// One deep copy without request_ids, the way the published index slims facts.
function slim(value) {
  if (Array.isArray(value)) return value.map(slim);
  if (value && typeof value === 'object') {
    const copy = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key === 'request_ids') continue;
      copy[key] = slim(entry);
    }
    return copy;
  }
  return value;
}

const AGENCIES = [
  agency({
    id: 'homeless-services', name: 'Department of Homeless Services', rank: 1,
    total: 7750000000, busiest: { date: '2025-03-05', notices: 6 },
    fresh: 30, vendorTotal: 100, half: 6, median: 12000, mwbe: 3, answered: 5, unanswered: 9, wait: 40,
  }),
  agency({
    id: 'youth-and-community-development', name: 'Youth and Community Development', rank: 2,
    total: 900000000, busiest: { date: '2025-06-26', notices: 25 },
    fresh: 25, vendorTotal: 50, half: 3, median: 40000, mwbe: 12, answered: 8, unanswered: 6, wait: 60,
  }),
  agency({
    id: 'housing-preservation-and-development', name: 'Housing Preservation and Development', rank: 4,
    total: 500000000, busiest: { date: '2025-04-02', notices: 9 },
    fresh: 40, vendorTotal: 60, half: 2, median: 30000, mwbe: 21, answered: 7, unanswered: 3, wait: 75,
  }),
  agency({
    id: 'sanitation', name: 'Sanitation', rank: 5,
    total: 300000000, busiest: { date: '2025-05-07', notices: 11 },
    fresh: 10, vendorTotal: 80, half: 1, median: 25000, mwbe: 5, answered: 6, unanswered: 6, wait: 88,
  }),
  agency({
    id: 'finance', name: 'Finance', rank: 6,
    total: 200000000, busiest: { date: '2025-02-12', notices: 3 },
    fresh: 5, vendorTotal: 40, half: 1, median: 18000, mwbe: 2, answered: 4, unanswered: 2, wait: 55,
    absence: { vendor: 'HARBOUR LINE LLC', name_withheld: false, years_since_previous: 21, previous_year: 2004 },
  }),
  agency({
    id: 'environmental-protection', name: 'Environmental Protection', rank: 7,
    total: 150000000, busiest: { date: '2025-06-11', notices: 7 },
    fresh: 8, vendorTotal: 60, half: 5, median: 22000, mwbe: 9, answered: 12, unanswered: 4, wait: 95,
  }),
  agency({
    id: 'transportation', name: 'Transportation', rank: 8,
    total: 100000000, busiest: { date: '2025-06-18', notices: 5 },
    fresh: 6, vendorTotal: 70, half: 7, median: 65000, mwbe: 87, mwbeTotal: 4350000, answered: 10, unanswered: 30, wait: 210,
  }),
  agency({
    id: 'parks-and-recreation', name: 'Parks and Recreation', rank: 9,
    total: 80000000, busiest: { date: '2025-03-19', notices: 4 },
    fresh: 12, vendorTotal: 50, half: 8, median: 975000, mwbe: 14, answered: 3, unanswered: 1, wait: 30,
  }),
  agency({
    id: 'correction', name: 'Correction', rank: 10,
    total: 50000000, busiest: { date: '2025-01-08', notices: 2 },
    fresh: 19, vendorTotal: 19, half: 9, median: 15000, mwbe: 1, answered: 2, unanswered: 1, wait: 47,
  }),
];

const TOO_SMALL = [
  { agency_id: 'aging', agency_name: 'Department for the Aging' },
  { agency_id: 'records-and-information-services', agency_name: 'Department of Records and Information Services' },
];

function indexPayload(year, rows, status) {
  return {
    schema: 'cityscroll.agency_year_index.v1',
    build_commit: 'b'.repeat(40),
    year,
    status,
    open_until: `${year + 1}-01-31`,
    read_through: READ_ON,
    source_read_on: READ_ON,
    agencies: rows.map(slim),
    too_small: year === YEAR ? TOO_SMALL : [],
  };
}

const INDEX_BODY = JSON.stringify(indexPayload(YEAR, AGENCIES, 'frozen'));
const INDEX_SHA256 = createHash('sha256').update(INDEX_BODY, 'utf8').digest('hex');
const NEXT_YEAR_BODY = JSON.stringify(indexPayload(YEAR + 1, AGENCIES.slice(0, 2), 'open'));

function assetEnv() {
  const files = new Map([
    [INDEX_PATH, INDEX_BODY],
    [`/data/agency-year-in-review/${YEAR + 1}.json`, NEXT_YEAR_BODY],
    ['/data/first_class_freshness_report.json', JSON.stringify({ schema: 'cityscroll.first_class_freshness_report.v1', deployment_identity: BUILD_COMMIT })],
  ]);
  for (const row of AGENCIES) {
    files.set(`/data/agency-year-in-review/${YEAR}/${row.agency_id}.json`, JSON.stringify({
      schema: 'cityscroll.agency_year_object.v1',
      build_commit: 'b'.repeat(40),
      agency_id: row.agency_id,
      year: YEAR,
      status: 'frozen',
      open_until: `${YEAR + 1}-01-31`,
      read_through: READ_ON,
      source_read_on: READ_ON,
      agency: row,
    }));
  }
  return {
    ASSETS: {
      async fetch(request) {
        const pathname = new URL(request.url).pathname;
        const body = files.get(pathname);
        if (!body) return new Response('missing', { status: 404, headers: { 'content-type': 'text/plain' } });
        return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
      },
    },
  };
}

async function get(pathname) {
  return edge.fetch(new Request(`https://cityscroll.org${pathname}`), assetEnv(), {});
}

function visibleText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/g, ' ')
    .replace(/<style[\s\S]*?<\/style>/g, ' ')
    .replace(/<\/(p|h1|h2|h3|li|td|th|tr|section|caption|div|ul|ol|table|article|span|text)>/g, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

// The verify gate: recompute every extreme from the published index, on its
// own, and hold the page to the named agency and value. A tie goes to the
// agency whose id comes first in the alphabet.
function pick(candidates, direction) {
  let best = null;
  for (const row of candidates) {
    if (!best) { best = row; continue; }
    if (row.value !== best.value) {
      const wins = direction === 'max' ? row.value > best.value : row.value < best.value;
      if (wins) best = row;
    } else if (row.agency.agency_id < best.agency.agency_id) {
      best = row;
    }
  }
  return best;
}

function recomputeExtremes(index) {
  const rows = index.agencies;
  const finite = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  const extremes = {};
  extremes.money = pick(rows.map((agency) => ({ agency, value: finite(agency.printed_award_total?.value) })).filter((row) => row.value > 0), 'max');
  extremes.newVendors = pick(rows.map((agency) => {
    const fresh = Array.isArray(agency.vendors_new_to_agency?.value) ? agency.vendors_new_to_agency.value.length : 0;
    const total = finite(agency.vendors_new_to_agency?.vendor_total);
    return { agency, value: total > 0 && fresh >= 20 ? fresh / total : null, fresh, total };
  }).filter((row) => row.value != null), 'max');
  extremes.half = pick(rows.map((agency) => ({ agency, value: finite(agency.vendors_for_half_the_money?.value) })).filter((row) => row.value > 0), 'min');
  extremes.absence = pick(rows.map((agency) => ({ agency, value: finite(agency.vendor_longest_absence?.value?.years_since_previous) })).filter((row) => row.value > 0), 'max');
  extremes.busiest = pick(rows.map((agency) => ({ agency, value: finite(agency.busiest_day?.value?.notices), date: agency.busiest_day?.value?.date })).filter((row) => row.value > 0), 'max');
  extremes.wait = pick(rows.map((agency) => ({ agency, value: finite(agency.bid_resolution?.wait_to_award?.value) })).filter((row) => row.value > 0), 'max');
  extremes.answered = pick(rows.map((agency) => {
    const answered = finite(agency.bid_resolution?.prior_year_open_answered?.value);
    const unanswered = finite(agency.bid_resolution?.prior_year_open_unanswered?.value);
    const total = (answered ?? 0) + (unanswered ?? 0);
    return { agency, value: answered >= 10 && total > 0 ? answered / total : null, answered, total };
  }).filter((row) => row.value != null), 'max');
  extremes.mwbe = pick(rows.map((agency) => ({ agency, value: finite(agency.mwbe_noncompetitive_small_purchases?.value) })).filter((row) => row.value > 0), 'max');
  extremes.median = pick(rows.map((agency) => ({ agency, value: finite(agency.median_award?.value) })).filter((row) => row.value > 0), 'max');
  return extremes;
}

const EXTREME_EXPECTATIONS = [
  { key: 'money', anchor: 'money', agency: 'homeless-services', label: /Most award money/, value: '$7,750,000,000', article: '$7,750,000,000' },
  { key: 'newVendors', anchor: 'new-vendors', agency: 'housing-preservation-and-development', label: /New to the agency/, value: '40 of the 60', article: '40 vendors' },
  { key: 'half', anchor: 'half', agency: 'finance', label: /Half the money/, value: '1 vendor', article: '1 vendor' },
  { key: 'absence', anchor: 'returned', agency: 'finance', label: /Back after an absence/, value: '21 years', article: '21 years' },
  { key: 'busiest', anchor: 'busiest', agency: 'youth-and-community-development', label: /Busiest day/, value: '25 notices', article: '25 notices' },
  { key: 'wait', anchor: 'wait', agency: 'transportation', label: /Wait from bid to award/, value: '210 days', article: '210 days' },
  { key: 'answered', anchor: 'answered', agency: 'environmental-protection', label: /Open bids answered/, value: '12 of the 16', article: '12 bids' },
  { key: 'mwbe', anchor: 'mwbe', agency: 'transportation', label: /M\/WBE small purchases/, value: '87 M/WBE noncompetitive small purchases', article: '87 awards' },
  { key: 'median', anchor: 'median', agency: 'parks-and-recreation', label: /Typical award/, value: '$975,000', article: '$975,000' },
];

test('the city-wide edition serves at /agencies/<year>-year-in-review/', async () => {
  const response = await get(CITY_PATH);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-robots-tag'), 'noindex');
  const html = await response.text();
  assert.match(html, /<h1>The City of New York in 2025\.<\/h1>/);
  assert.match(html, /name="robots" content="noindex"/);
  assert.match(html, new RegExp(`rel="canonical" href="https://cityscroll.org${CITY_PATH}"`));
  assert.equal(/<script\b/i.test(html), false);
  const text = visibleText(html);
  assert.match(text, /2025 edition/);
  assert.match(text, new RegExp(`read on ${READ_ON_TEXT}`));
  assert.match(html, new RegExp(`href="${INDEX_URL.replace(/[/.]/g, '\\$&')}"`));
});

test('the page head carries the input hash and the build commit', async () => {
  const response = await get(CITY_PATH);
  const html = await response.text();
  assert.match(html, new RegExp(`<meta name="input-sha256" content="${INDEX_SHA256}">`));
  assert.match(html, new RegExp(`<meta name="build-commit" content="${BUILD_COMMIT}">`));
});

test('the edition path wins over the entity route, and no agency id takes that form', async () => {
  assert.equal(edgeRequestKind(`https://cityscroll.org${CITY_PATH}`), 'city-year-review');
  assert.equal(edgeRequestKind('https://cityscroll.org/agencies/finance/'), 'entity');
  assert.equal(reviewedAgencyId('2025-year-in-review'), null);
  assert.equal(reviewedAgencyId('2026-year-in-review'), null);
  const response = await get(CITY_PATH);
  const html = await response.text();
  assert.match(html, /The City of New York in 2025/);
  assert.equal(/<h1>Page not found<\/h1>/.test(html), false);
  const bare = await get(CITY_PATH.slice(0, -1));
  assert.equal(bare.status, 301);
  assert.equal(bare.headers.get('location'), `https://cityscroll.org${CITY_PATH}`);
  for (const pathname of ['/agencies/2024-year-in-review/', '/agencies/2027-year-in-review/']) {
    const missing = await get(pathname);
    assert.equal(missing.status, 404, pathname);
    assert.match(await missing.text(), /<h1>Page not found<\/h1>/, pathname);
  }
});

test('each extreme names the agency and value recomputed from the index', async () => {
  const index = JSON.parse(INDEX_BODY);
  const recomputed = recomputeExtremes(index);
  const response = await get(CITY_PATH);
  const html = await response.text();
  const items = [...html.matchAll(/<li>([\s\S]*?)<\/li>/g)].map((match) => match[1]);
  for (const expected of EXTREME_EXPECTATIONS) {
    const winner = recomputed[expected.key];
    assert.ok(winner, `recomputed ${expected.key}`);
    assert.equal(winner.agency.agency_id, expected.agency, `recomputed ${expected.key} winner`);
    const item = items.find((htmlItem) => expected.label.test(visibleText(htmlItem)));
    assert.ok(item, `page lists ${expected.key}`);
    const text = visibleText(item);
    const row = AGENCIES.find((agencyRow) => agencyRow.agency_id === expected.agency);
    assert.ok(text.includes(row.agency_name) || text.includes('Department of Youth and Community Development')
      || ['DYCD', 'HPD', 'DEP', 'DOT', 'DSNY', 'Finance', 'Parks'].some((short) => text.includes(short)), `${expected.key} names the agency`);
    assert.ok(text.includes(expected.value), `${expected.key} prints ${expected.value}: ${text}`);
    assert.ok(item.includes(`href="/agencies/${expected.agency}/${YEAR}-year-in-review/#yr-${expected.agency}-${YEAR}-${expected.anchor}"`), `${expected.key} links to the matching sentence`);
  }
  // The half-money tie between finance and sanitation (both 1) goes to the
  // agency whose id comes first in the alphabet: finance.
  const half = items.find((htmlItem) => /Half the money/.test(visibleText(htmlItem)));
  assert.ok(half.includes(`/agencies/finance/`), 'the tie goes to finance');
  assert.equal(half.includes(`/agencies/sanitation/`), false, 'the tie does not name sanitation');
  // Gates: correction has 19 of 19 new vendors (a larger share) but under 20;
  // parks answered 3 of 4 (a larger share) but under ten. Neither can win.
  const fresh = items.find((htmlItem) => /New to the agency/.test(visibleText(htmlItem)));
  assert.equal(fresh.includes('/agencies/correction/'), false);
  const answered = items.find((htmlItem) => /Open bids answered/.test(visibleText(htmlItem)));
  assert.equal(answered.includes('/agencies/parks-and-recreation/'), false);
});

test('every number in the extremes carries a visible label', async () => {
  const response = await get(CITY_PATH);
  const html = await response.text();
  const list = /<ul class="year-review-extremes">([\s\S]*?)<\/ul>/.exec(html);
  assert.ok(list, 'extremes list renders');
  const items = [...list[1].matchAll(/<li>([\s\S]*?)<\/li>/g)].map((match) => match[1]);
  assert.equal(items.length, EXTREME_EXPECTATIONS.length);
  for (const item of items) {
    assert.match(item, /<span class="year-review-extreme-label">[^<]*[A-Za-z][^<]*<\/span>/, 'a visible label');
    assert.match(item, /<span class="year-review-value">[^<]*\d[^<]*<\/span>/, 'a labelled value');
    const stripped = item
      .replace(/<span class="year-review-extreme-label">[\s\S]*?<\/span>/g, '')
      .replace(/<span class="year-review-value">[\s\S]*?<\/span>/g, '')
      .replace(/<[^>]+>/g, '');
    assert.equal(/\d/.test(stripped), false, `a bare number without a label: ${stripped}`);
  }
  const text = visibleText(html);
  assert.match(text, new RegExp(`read on ${READ_ON_TEXT}`));
});

test('every agency is listed with its headline, and the small agencies are named in one line', async () => {
  const response = await get(CITY_PATH);
  const html = await response.text();
  for (const row of AGENCIES) {
    assert.ok(html.includes(`href="/agencies/${row.agency_id}/${YEAR}-year-in-review/"`), row.agency_id);
  }
  const small = /<p class="year-review-small">([\s\S]*?)<\/p>/.exec(html);
  assert.ok(small, 'the too-small line renders');
  for (const row of TOO_SMALL) {
    assert.ok(small[1].includes(`href="/agencies/${row.agency_id}/"`), row.agency_id);
    assert.ok(small[1].includes(row.agency_name), row.agency_name);
  }
});

test('the share image renders the headline, the longest agency name, and the year, and nothing else', async () => {
  const longest = AGENCIES.reduce((best, row) => (row.agency_name.length > best.agency_name.length ? row : best), AGENCIES[0]);
  assert.equal(longest.agency_id, 'housing-preservation-and-development');
  const response = await get(`/agencies/${longest.agency_id}/${YEAR}-year-in-review/share.svg`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /image\/svg\+xml/);
  const svg = await response.text();
  const words = (value) => visibleText(value).split(' ').filter(Boolean);
  const textWords = words(svg);
  const fullName = 'Department of Housing Preservation and Development';
  for (const word of words(fullName)) assert.ok(textWords.includes(word), word);
  for (const word of words('HPD announced more in awards than in any year on record.')) assert.ok(textWords.includes(word), word);
  assert.ok(textWords.includes(String(YEAR)), 'the year renders');
  const allowed = new Set([...words(fullName), ...words('HPD announced more in awards than in any year on record.'), String(YEAR)]);
  for (const word of textWords) assert.ok(allowed.has(word), `share image prints only headline, agency and year: ${word}`);
  const city = await get(`/agencies/${YEAR}-year-in-review/share.svg`);
  assert.equal(city.status, 200);
  const citySvg = await city.text();
  assert.ok(citySvg.includes('The'), 'the city share image renders');
  const page = await get(CITY_PATH);
  const html = await page.text();
  assert.match(html, new RegExp(`property="og:image" content="https://cityscroll.org/agencies/${YEAR}-year-in-review/share.svg"`));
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

test('a reader follows every extreme to the matching sentence at both widths', { timeout: 120000 }, async () => {
  const env = assetEnv();
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url, 'https://cityscroll.org').pathname;
    if (/\.(?:css|svg|woff2?)$/i.test(pathname) && !pathname.endsWith('share.svg')) {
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
from playwright.sync_api import sync_playwright
base = "http://127.0.0.1:${port}"
city = ${JSON.stringify(CITY_PATH)}
expectations = ${JSON.stringify(EXTREME_EXPECTATIONS.map((item) => ({
    anchor: item.anchor,
    agency: item.agency,
    article: item.article,
  })))}
with sync_playwright() as p:
    browser = p.chromium.launch()
    try:
        for width in (1280, 390):
            page = browser.new_page(viewport={"width": width, "height": 900})
            response = page.goto(base + city, wait_until="domcontentloaded")
            assert response.status == 200, (width, response.status)
            links = page.locator(".year-review-extremes a")
            assert links.count() == len(expectations), (width, links.count())
            hrefs = [links.nth(index).get_attribute("href") for index in range(links.count())]
            for expected, href in zip(expectations, hrefs):
                assert href == "/agencies/%s/%d-year-in-review/#yr-%s-%d-%s" % (
                    expected["agency"], 2025, expected["agency"], 2025, expected["anchor"]), href
                followed = page.goto(base + href, wait_until="domcontentloaded")
                assert followed.status == 200, (width, href, followed.status)
                panel = page.locator("#yr-%s-2025-%s" % (expected["agency"], expected["anchor"]))
                panel.wait_for(state="visible")
                text = page.locator("article").inner_text()
                assert expected["article"] in text, (width, expected["key"], text[:400])
                page.go_back(wait_until="domcontentloaded")
            box = page.evaluate("() => ({scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth})")
            assert box["scroll"] <= box["client"] + 1, (width, box)
            for label in page.locator(".year-review-extreme-label").all():
                assert label.is_visible(), (width, label.inner_text())
            page.close()
        longest = ${JSON.stringify(`/agencies/housing-preservation-and-development/${YEAR}-year-in-review/share.svg`)}
        page = browser.new_page()
        response = page.goto(base + longest, wait_until="domcontentloaded")
        assert response.status == 200, response.status
        assert (response.headers.get("content-type") or "").startswith("image/svg+xml"), response.headers
        for word in "Department of Housing Preservation and Development".split():
            assert word in page.content(), word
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
    await new Promise((resolve) => server.close(resolve));
  }
});

test('the loader only accepts a published index for a year in range', async () => {
  const files = new Map([[INDEX_PATH, new TextEncoder().encode(INDEX_BODY)]]);
  const readBytes = async (pathname) => files.get(pathname) || null;
  const loaded = await loadCityYearReview(readBytes, YEAR + 1, YEAR);
  assert.equal(Number(loaded.index.year), YEAR);
  assert.ok(loaded.indexBytes instanceof Uint8Array);
  assert.deepEqual(loaded.publishedYears, [YEAR]);
  assert.equal(await loadCityYearReview(readBytes, YEAR + 1, YEAR + 1), null);
  assert.equal(await loadCityYearReview(readBytes, YEAR + 1, 1999), null);
  assert.equal(cityYearReviewPath(YEAR), CITY_PATH);
});
