import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { renderAgencyYearReview, renderAgencyYearReviewDocument } from '../site/agency_year_review.mjs';
import { withTempDirSync } from '../tools/lib/with_temp_dir.mjs';

const AXE = new URL('./functional/assets/axe.min.js', import.meta.url);

function fact(value, extras = {}) {
  const notices = extras.request_ids || [];
  return {
    value,
    reason: value == null ? 'absent' : null,
    rule: extras.rule || 'Counted from the printed notices.',
    rule_id: extras.rule_id || 'rule',
    checks: extras.checks || 'notices',
    request_ids: notices,
    count: extras.count ?? notices.length,
    source_read_on: extras.source_read_on || '2024-12-31',
    ...extras.fields,
  };
}

function moneyHistory(year, values) {
  const history = Object.entries(values).map(([key, value]) => fact(value, {
    rule_id: 'printed_award_total',
    fields: { year: Number(key) },
    request_ids: value == null ? [] : [`m${key}`],
  }));
  const current = history.find((row) => row.year === year) || fact(null, { rule_id: 'printed_award_total' });
  const prior = history.find((row) => row.year === year - 1) || fact(null, { rule_id: 'printed_award_total', fields: { year: year - 1 } });
  return { ...current, prior_year: prior, history };
}

function countHistory(year, values, ruleId) {
  const history = Object.entries(values).map(([key, value]) => fact(value, {
    rule_id: ruleId,
    fields: { year: Number(key) },
    request_ids: Array.from({ length: Math.min(value || 0, 3) }, (_, index) => `${ruleId}-${key}-${index}`),
    count: value || 0,
  }));
  const current = history.find((row) => row.year === year) || fact(0, { rule_id: ruleId, count: 0 });
  const prior = history.find((row) => row.year === year - 1) || fact(0, { rule_id: ruleId, fields: { year: year - 1 }, count: 0 });
  return { ...current, prior_year: prior, history };
}

function agency(spec) {
  const year = spec.year;
  const awards = spec.awards ?? 10;
  const priorAwards = spec.priorAwards ?? 10;
  const total = spec.total ?? 1000000;
  const priorTotal = spec.priorTotal ?? 800000;
  const word = spec.word === undefined ? null : spec.word;
  return {
    agency_id: spec.id,
    agency_name: spec.name,
    notices: countHistory(year, { [year - 1]: spec.priorNotices ?? 8, [year]: spec.notices ?? 12 }, 'agency_notices'),
    awards: countHistory(year, { [year - 1]: priorAwards, [year]: awards }, 'agency_awards'),
    printed_award_total: moneyHistory(year, { [year - 1]: priorTotal, [year]: total, ...(spec.earlierTotal ? { [spec.earlierYear]: spec.earlierTotal } : {}) }),
    record: {
      printed_award_total: fact(spec.recordYear ?? null, {
        rule_id: 'record_printed_award_total',
        fields: { flag: spec.recordFlag ?? null, year: spec.recordYear ?? null },
        count: 0,
      }),
    },
    award_notice_share: fact(spec.noticeShare || { numerator: 10, denominator: 31 }, { rule_id: 'award_notice_share', count: awards }),
    award_money_share: fact(spec.moneyShare || { numerator: 2, denominator: 3 }, { rule_id: 'award_money_share', count: 2 }),
    rank_by_award_money: fact(spec.rank ?? 2, { rule_id: 'rank_by_award_money', count: 1 }),
    busiest_day: spec.busiest === null ? fact(null, { rule_id: 'busiest_day', count: 0 }) : fact(
      spec.busiest || { date: `${year}-06-04`, notices: 4 },
      { rule_id: 'busiest_day', request_ids: ['busy-1', 'busy-2'], count: (spec.busiest || { notices: 4 }).notices, fields: { date: (spec.busiest || { date: `${year}-06-04` }).date } },
    ),
    distinguishing_word: word
      ? fact(word, {
        rule_id: 'distinguishing_word',
        request_ids: ['word-1'],
        count: spec.wordTitles ?? 8,
        fields: { this_year_titles: spec.wordTitles ?? 8, prior_three_year_average: { numerator: 3, denominator: 3 }, no_earlier_use: false },
      })
      : fact(null, { rule_id: 'distinguishing_word', count: 0 }),
    largest_award: fact(spec.largest ?? 500000, { rule_id: 'largest_award', request_ids: ['large-1'], count: 1 }),
    median_award: fact(spec.median ?? 25000, { rule_id: 'median_award', request_ids: ['med-1'], count: 4 }),
    vendors_for_half_the_money: fact(spec.half ?? 3, { rule_id: 'vendors_for_half_the_money', request_ids: ['half-1'], count: spec.half ?? 3 }),
    vendors_new_to_agency: fact(spec.newVendors || [], {
      rule_id: 'vendors_new_to_agency',
      count: spec.newVendorNotices ?? (spec.newVendors || []).length,
      fields: spec.vendorTotal == null ? {} : { vendor_total: spec.vendorTotal },
    }),
    vendor_most_years: fact(spec.mostYears ?? { vendor: 'LONG RUNNING LLC', name_withheld: false, years: 6 }, {
      rule_id: 'vendor_most_years',
      request_ids: ['long-1'],
      count: 1,
    }),
    vendor_longest_absence: fact(spec.absence === undefined ? null : spec.absence, {
      rule_id: 'vendor_longest_absence',
      request_ids: spec.absence ? ['back-1'] : [],
      count: spec.absence ? 1 : 0,
    }),
    competitive_sealed_bids: fact(spec.bids ?? 2, { rule_id: 'competitive_sealed_bids', count: spec.bids ?? 2, request_ids: (spec.bids ?? 2) ? ['csb-1'] : [] }),
    competitive_sealed_proposals: fact(spec.proposals ?? 1, { rule_id: 'competitive_sealed_proposals', count: spec.proposals ?? 1, request_ids: (spec.proposals ?? 1) ? ['csp-1'] : [] }),
    bid_resolution: spec.bidsSection === false ? null : {
      match_rate: fact(spec.match || { numerator: 6, denominator: 10 }, { rule_id: 'match_rate', count: 10, request_ids: ['bid-1'] }),
      prior_year_open_answered: fact(spec.answered ?? 2, { rule_id: 'prior_year_open_answered', count: spec.answered ?? 2, request_ids: (spec.answered ?? 2) ? ['ans-1'] : [] }),
      prior_year_open_unanswered: fact(spec.unanswered ?? 1, { rule_id: 'prior_year_open_unanswered', count: spec.unanswered ?? 1, request_ids: (spec.unanswered ?? 1) ? ['open-1'] : [] }),
      this_year_unanswered: fact(spec.leftOpen ?? 2, { rule_id: 'this_year_unanswered', count: spec.leftOpen ?? 2, request_ids: (spec.leftOpen ?? 2) ? ['left-1'] : [] }),
    },
  };
}

function edition(year, agencies, readThrough, status) {
  return {
    year,
    status,
    open_until: `${year + 1}-01-31`,
    read_through: readThrough,
    agencies,
  };
}

const dycd = agency({
  id: 'youth-and-community-development',
  name: 'Youth and Community Development',
  year: 2024,
  awards: 40,
  priorAwards: 30,
  total: 9000000,
  priorTotal: 4000000,
  earlierYear: 2018,
  earlierTotal: 1000000,
  recordFlag: 'none',
  recordYear: null,
  word: 'YOUTH',
  wordTitles: 12,
  half: 3,
  rank: 2,
  bids: 4,
  proposals: 2,
  newVendors: [{ vendor: 'NORTH STAR INC', name_withheld: false, count: 1, amount: 20000 }],
});
const dep = agency({
  id: 'environmental-protection',
  name: 'Environmental Protection',
  year: 2023,
  awards: 8,
  priorAwards: 7,
  total: 2000000,
  priorTotal: 2500000,
  recordYear: 2022,
  recordFlag: null,
  word: null,
  half: 1,
  newVendors: [{ vendor: 'HARBOR WORKS LLC', name_withheld: false, count: 1, amount: 2000000 }],
  bids: 1,
  proposals: 2,
});
const parks = agency({
  id: 'parks-and-recreation',
  name: 'Parks and Recreation',
  year: 2022,
  awards: 12,
  priorAwards: 11,
  word: null,
  half: 4,
  recordYear: 2021,
  bids: 2,
  proposals: 2,
});
const health = agency({
  id: 'health-and-mental-hygiene',
  name: 'Health and Mental Hygiene',
  year: 2021,
  awards: 6,
  priorAwards: 20,
  word: null,
  half: 4,
  recordYear: 2020,
  bids: 0,
  proposals: 3,
});
const sanitation = agency({
  id: 'sanitation',
  name: 'Sanitation',
  year: 2020,
  awards: 9,
  priorAwards: 8,
  word: 'COLLECTION',
  wordTitles: 1,
  half: 3,
  recordYear: 2019,
  bids: 0,
  proposals: 0,
});
const finance = agency({
  id: 'finance',
  name: 'Finance',
  year: 2019,
  awards: 15,
  priorAwards: 14,
  word: null,
  half: 5,
  recordYear: 2018,
  bidsSection: false,
  busiest: { date: '2019-03-11', notices: 2 },
});
const transportation = agency({
  id: 'transportation',
  name: 'Transportation',
  year: 2024,
  awards: 11,
  priorAwards: 10,
  word: null,
  half: 3,
  recordYear: 2023,
  busiest: { date: '2024-06-04', notices: 5 },
});
const hpd = agency({
  id: 'housing-preservation-and-development',
  name: 'Housing Preservation and Development',
  year: 2018,
  awards: 10,
  priorAwards: 9,
  word: null,
  half: 4,
  recordYear: 2017,
  absence: { vendor: 'RIVER HOUSING LP', name_withheld: false, years_since_previous: 16, previous_year: 2002 },
  vendorTotal: 10,
  newVendors: [
    { vendor: 'ONE NEW LLC', name_withheld: false, count: 1, amount: 1000 },
    { vendor: 'TWO NEW LLC', name_withheld: false, count: 1, amount: 1000 },
    { vendor: 'THREE NEW LLC', name_withheld: false, count: 1, amount: 1000 },
    { vendor: 'FOUR NEW LLC', name_withheld: false, count: 1, amount: 1000 },
    { vendor: 'FIVE NEW LLC', name_withheld: false, count: 1, amount: 1000 },
  ],
  newVendorNotices: 5,
});

const peer = agency({
  id: 'correction',
  name: 'Correction',
  year: 2024,
  awards: 4,
  total: 100000,
  word: null,
  half: 2,
});

function inputFor(row, readThrough, status, year) {
  return {
    agency: row,
    edition: edition(year, [row, { ...peer, printed_award_total: moneyHistory(year, { [year]: 100000 }) }], readThrough, status),
  };
}

const CASES = [
  ['dycd-2024', inputFor(dycd, '2025-02-02', 'frozen', 2024), /DYCD announced more in awards than in any year on record/],
  ['dep-2023', inputFor(dep, '2024-03-01', 'frozen', 2023), /One vendor received at least half/],
  ['parks-2022', inputFor(parks, '2023-03-01', 'frozen', 2022), /4 vendors received at least half/],
  ['health-2021', inputFor(health, '2022-03-01', 'frozen', 2021), /The Health Department announced fewer awards than in 2020/],
  ['sanitation-2020', inputFor(sanitation, '2021-03-01', 'frozen', 2020), /0 awards were competitive sealed bids/],
  ['finance-2019', inputFor(finance, '2020-03-01', 'frozen', 2019), /Department of Finance/],
  ['transportation-2024', inputFor(transportation, '2024-06-15', 'open', 2024), /stays open through January 31, 2025/],
  ['hpd-2018', inputFor(hpd, '2019-03-01', 'frozen', 2018), /after 16 years/],
];

function visibleText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/g, ' ')
    .replace(/<style[\s\S]*?<\/style>/g, ' ')
    .replace(/<\/(p|h1|h2|li|td|th|tr|section|caption|div|ul|ol|table|article)>/g, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function numbersIn(text) {
  return [...text.matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((match) => match[0].replace(/,/g, ''));
}

function factsNumbers(value, found = new Set()) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    found.add(String(value));
    if (!Number.isInteger(value)) found.add(String(Math.trunc(value)));
  } else if (typeof value === 'string') {
    for (const match of value.matchAll(/\d+/g)) found.add(match[0]);
  } else if (Array.isArray(value)) {
    found.add(String(value.length));
    for (const entry of value) factsNumbers(entry, found);
  } else if (value && typeof value === 'object') {
    for (const entry of Object.values(value)) factsNumbers(entry, found);
  }
  return found;
}

test('full text snapshots cover eight agency-years', () => {
  assert.equal(CASES.length >= 8, true);
  for (const [name, input, headline] of CASES) {
    const html = renderAgencyYearReview(input);
    const text = visibleText(html);
    const expectedPath = new URL(`./fixtures/agency_year_review/${name}.txt`, import.meta.url);
    const expected = readFileSync(expectedPath, 'utf8').trim();
    assert.equal(text, expected, name);
    assert.match(text, headline, name);
  }
});

test('prose has no undefined, NaN, doubled space, or count that disagrees with its noun', () => {
  const pair = /(\d+) (award|awards|vendor|vendors|notice|notices|bid|bids|year|years|day|days)\b/g;
  for (const [name, input] of CASES) {
    const html = renderAgencyYearReview(input);
    const text = visibleText(html);
    assert.equal(text.includes('undefined'), false, name);
    assert.equal(text.includes('NaN'), false, name);
    assert.equal(/ {2,}/.test(html.replace(/<[^>]+>/g, '')), false, name);
    for (const match of text.matchAll(pair)) {
      const count = Number(match[1]);
      const word = match[2];
      const singular = word.endsWith('s') ? word.slice(0, -1) : word;
      const expected = count === 1 ? singular : `${singular}s`;
      assert.equal(word, expected, `${name}: ${match[0]}`);
    }
  }
});

test('every number in the article is in the facts record', () => {
  for (const [name, input] of CASES) {
    const text = visibleText(renderAgencyYearReview(input));
    const known = factsNumbers(input);
    for (const token of numbersIn(text)) {
      assert.equal(known.has(token), true, `${name} prints ${token}`);
    }
  }
});

test('sections drop out when their facts are absent, and the required sentences appear once', () => {
  const financeText = visibleText(renderAgencyYearReview(CASES[5][1]));
  assert.equal(financeText.includes('withdrawn'), false);
  assert.equal(financeText.includes('stands out'), false);
  const dycdText = visibleText(renderAgencyYearReview(CASES[0][1]));
  assert.equal(dycdText.split('whole term').length, 2);
  assert.equal(dycdText.includes('Department of Youth and Community Development'), true);
  assert.equal(dycdText.includes('about one in three'), true);
  assert.equal(dycdText.includes('more than half'), true);
  assert.equal(dycdText.includes('withdrawn'), true);
  assert.match(dycdText, /Youth is the word that stands out/);
  const sanitation = visibleText(renderAgencyYearReview(CASES[4][1]));
  assert.match(sanitation, /0 awards were competitive sealed proposals/);
  const depText = visibleText(renderAgencyYearReview(CASES[1][1]));
  assert.match(depText, /Harbor Works Llc|Harbor Works LLC|HARBOR WORKS LLC/);
});

test('a figure with notices is a link to its own panel', () => {
  const html = renderAgencyYearReviewDocument(CASES[0][1]);
  assert.match(html, /href="#yr-youth-and-community-development-2024-money"/);
  assert.match(html, /id="yr-youth-and-community-development-2024-money"/);
  assert.match(html, /href="\/notices\/m2024"/);
  assert.match(html, /Counting rule/);
  assert.match(html, /Correction/);
  assert.match(html, /href="\/agency_year_review.css"/);
  assert.match(html, /href="\/brand.css"/);
  assert.equal(html.includes('undefined'), false);
});

test('axe reports no violations on the article document', () => {
  withTempDirSync('agency-year-review-a11y', (dir) => {
    const htmlPath = join(dir, 'article.html');
    writeFileSync(htmlPath, renderAgencyYearReviewDocument(CASES[0][1]));
    const script = `
import pathlib
from playwright.sync_api import sync_playwright
html = pathlib.Path(${JSON.stringify(htmlPath)}).read_text()
axe = pathlib.Path(${JSON.stringify(AXE.pathname)}).read_text()
with sync_playwright() as p:
    browser = p.chromium.launch()
    page = browser.new_page()
    page.set_content(html, wait_until='load')
    page.add_script_tag(content=axe)
    result = page.evaluate('axe.run(document, { resultTypes: ["violations"] })')
    browser.close()
violations = result.get('violations') or []
print(len(violations))
for item in violations:
    print(item.get('id'), item.get('impact'), item.get('help'))
`;
    const py = join(dir, 'axe_check.py');
    writeFileSync(py, script);
    const run = spawnSync('python3', [py], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const lines = (run.stdout || '').trim().split('\n');
    assert.equal(lines[0], '0', run.stdout);
  });
});
