// One agency-year facts record, rendered as a single column of prose.
// Figures that rest on notices link to a panel. The panel is a document
// fragment, so it opens without a script.

import { canonicalAgency, resolveAgencyIdentity } from './agency_identity.mjs';
import { renderCivicDocumentAssets, renderCivicDocumentMast, renderNodeFooter } from './civic_document_chrome.mjs';

const FAMILIAR = Object.freeze({
  'youth-and-community-development': ['Department of Youth and Community Development', 'DYCD'],
  'environmental-protection': ['Department of Environmental Protection', 'DEP'],
  'parks-and-recreation': ['Department of Parks and Recreation', 'Parks'],
  'health-and-mental-hygiene': ['Department of Health and Mental Hygiene', 'the Health Department'],
  sanitation: ['Department of Sanitation', 'DSNY'],
  finance: ['Department of Finance', 'Finance'],
  transportation: ['Department of Transportation', 'DOT'],
  'housing-preservation-and-development': ['Department of Housing Preservation and Development', 'HPD'],
});

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const BUSINESS = new Set(['LLC', 'INC', 'LP', 'LLP', 'PC', 'PLLC', 'CO', 'CORP']);

const TERM_NOTE = 'A printed amount usually covers a contract\'s whole term, so a big year can mean long contracts and not a bigger budget.';
const OPEN_NOTE = 'A bid can be withdrawn or awarded without a notice that carries its number, so an open bid does not show that anything is late.';

function esc(value) {
  return String(value ?? '').replace(/[<>&"']/g, (char) => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;',
  }[char]));
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function countNoun(count, singular, plural = `${singular}s`) {
  const number = finite(count);
  if (number == null) return '';
  return `${number} ${number === 1 ? singular : plural}`;
}

function formatMoney(value) {
  const number = finite(value);
  if (number == null) return '';
  const sign = number < 0 ? '-' : '';
  const [whole, fraction] = Math.abs(number).toFixed(Number.isInteger(number) ? 0 : 2).split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${sign}$${fraction ? `${grouped}.${fraction}` : grouped}`;
}

function displayVendor(name) {
  return String(name || '').split(/\s+/).filter(Boolean).map((part) => {
    const upper = part.toUpperCase();
    if (BUSINESS.has(upper)) return upper;
    return upper.charAt(0) + upper.slice(1).toLowerCase();
  }).join(' ');
}

function displayWord(word) {
  const text = String(word || '').toLowerCase();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : '';
}

function namesFor(agency) {
  const identity = canonicalAgency(agency?.agency_name || agency?.agency_id || '');
  const pair = FAMILIAR[agency?.agency_id] || FAMILIAR[identity.canonical_id];
  if (pair) return { full: pair[0], short: pair[1], id: agency.agency_id || identity.canonical_id };
  const full = agency?.agency_name || identity.canonical_name || 'This agency';
  return { full, short: full, id: agency?.agency_id || identity.canonical_id };
}

function headlineName(short) {
  return short.startsWith('the ') ? `The ${short.slice(4)}` : short;
}

function formatDate(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  if (!match) return '';
  const month = MONTHS[Number(match[2]) - 1];
  if (!month) return '';
  return `${month} ${Number(match[3])}, ${match[1]}`;
}

function weekdayIndex(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  if (!match) return null;
  const month = Number(match[2]);
  let year = Number(match[1]);
  const day = Number(match[3]);
  const offset = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4];
  if (month < 3) year -= 1;
  return (year + Math.floor(year / 4) - Math.floor(year / 100) + Math.floor(year / 400) + offset[month - 1] + day) % 7;
}

function sharePhrase(fraction) {
  if (!fraction || typeof fraction !== 'object') return '';
  const numerator = finite(fraction.numerator);
  const denominator = finite(fraction.denominator);
  if (numerator == null || denominator == null || denominator <= 0) return '';
  const exact = `${numerator} of ${denominator}`;
  if (numerator === 0) return `none (${exact})`;
  if (numerator === denominator) return `all of them (${exact})`;
  const ratio = numerator / denominator;
  if (numerator * 2 === denominator) return `half (${exact})`;
  if (ratio > 0.5) return `more than half (${exact})`;
  const words = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
  for (let denominatorWord = 2; denominatorWord <= 10; denominatorWord += 1) {
    if (Math.abs(ratio - (1 / denominatorWord)) <= 0.02) {
      const about = Math.abs(ratio - (1 / denominatorWord)) < 1e-9 ? '' : 'about ';
      return `${about}one in ${words[denominatorWord]} (${exact})`;
    }
  }
  return exact;
}

function panelId(agencyId, year, key) {
  return `yr-${String(agencyId || 'agency').toLowerCase()}-${year}-${key}`.replace(/[^a-z0-9-]+/g, '-');
}

function noticeLinks(ids) {
  const unique = [];
  for (const id of ids || []) {
    const text = String(id || '').trim();
    if (text && !unique.includes(text)) unique.push(text);
  }
  return unique.slice(0, 40).map((id) => `<li><a href="/notices/${encodeURIComponent(id)}">${esc(id)}</a></li>`).join('');
}

function peerRows(agencies, selfId, read) {
  return (agencies || [])
    .filter((agency) => agency && agency.agency_id !== selfId)
    .map((agency) => {
      const text = read(agency);
      if (!text) return '';
      return `<tr><td>${esc(namesFor(agency).short)}</td><td>${esc(text)}</td></tr>`;
    })
    .filter(Boolean)
    .join('');
}

function panel({ id, measures }) {
  const blocks = measures.map((measure) => {
    const links = noticeLinks(measure.requestIds);
    const rows = measure.peers;
    return `<h2>Counting rule</h2><p>${esc(measure.rule)}</p>${links ? `<ol>${links}</ol>` : ''}${rows ? `<table><caption>Other agencies on this measure</caption><thead><tr><th scope="col">Agency</th><th scope="col">Value</th></tr></thead><tbody>${rows}</tbody></table>` : ''}`;
  }).join('');
  return `<section id="${esc(id)}" class="year-review-panel" aria-label="${esc(measures[0]?.label || 'Counting rule')}" tabindex="-1"><p><a href="#main">Close</a></p>${blocks}</section>`;
}

function figure(text, id, linked) {
  if (!text) return '';
  if (!linked) return esc(text);
  return `<a href="#${esc(id)}">${esc(text)}</a>`;
}

function headlineFor(agency, year) {
  const names = namesFor(agency);
  const printed = agency.printed_award_total;
  const awards = agency.awards;
  const record = agency.record?.printed_award_total;
  const half = finite(agency.vendors_for_half_the_money?.value);
  const word = agency.distinguishing_word;
  const wordTitles = finite(word?.this_year_titles);
  const awardCount = finite(awards?.value);
  const priorAwards = finite(awards?.prior_year?.value);
  const newcomers = Array.isArray(agency.vendors_new_to_agency?.value) ? agency.vendors_new_to_agency.value : [];
  const vendorTotal = finite(agency.vendors_new_to_agency?.vendor_total);
  const absence = agency.vendor_longest_absence?.value;
  const currentTotal = finite(printed?.value);

  let headline = `${headlineName(names.short)} in ${year}.`;
  if (record?.flag === 'none' && currentTotal != null) {
    headline = `${headlineName(names.short)} announced more in awards than in any year on record.`;
  } else if (finite(record?.value) != null && year != null && year - record.value >= 5 && currentTotal != null) {
    headline = `${headlineName(names.short)} announced more in awards than in any year since ${record.value}.`;
  } else if (word?.value && awardCount > 0 && wordTitles != null && wordTitles / awardCount >= 0.25) {
    headline = `${headlineName(names.short)} award titles often include the word ${displayWord(word.value)}.`;
  } else if (half === 1) {
    headline = `One vendor received at least half of the award money ${names.short} printed.`;
  } else if (vendorTotal != null && vendorTotal > 0 && newcomers.length / vendorTotal >= 0.43) {
    headline = `${countNoun(newcomers.length, 'vendor')} of ${vendorTotal} with an award from ${names.short} were new to the agency.`;
  } else if (priorAwards > 0 && awardCount != null && awardCount >= priorAwards * 2) {
    headline = `${headlineName(names.short)} announced about twice as many awards as in ${year - 1}.`;
  } else if (finite(absence?.years_since_previous) >= 15) {
    headline = `${absence.vendor ? displayVendor(absence.vendor) : 'A vendor'} has an award from ${names.short} again after ${countNoun(absence.years_since_previous, 'year')}.`;
  } else if (priorAwards > 0 && awardCount != null && awardCount <= priorAwards * 0.6) {
    headline = `${headlineName(names.short)} announced fewer awards than in ${year - 1}.`;
  } else if (half === 2) {
    headline = `Two vendors received at least half of the award money ${names.short} printed.`;
  } else if (half != null) {
    headline = `${countNoun(half, 'vendor')} received at least half of the award money ${names.short} printed.`;
  }
  return headline;
}

function build(input) {
  const agency = input?.agency || input;
  const edition = input?.edition || {};
  const year = finite(edition.year) ?? finite(agency?.printed_award_total?.year);
  const names = namesFor(agency);
  const agencies = edition.agencies || [];
  const panels = [];
  const sections = [];

  const usePanel = (key, measures) => {
    const id = panelId(names.id, year, key);
    const ready = measures.filter((measure) => measure && measure.rule);
    if (!ready.length) return { id, linked: false };
    panels.push(panel({
      id,
      measures: ready.map((measure) => ({
        ...measure,
        peers: peerRows(agencies, names.id, measure.peer || (() => '')),
      })),
    }));
    return { id, linked: ready.some((measure) => finite(measure.count) > 0) };
  };

  const printed = agency.printed_award_total;
  const awards = agency.awards;
  const record = agency.record?.printed_award_total;
  const half = finite(agency.vendors_for_half_the_money?.value);
  const word = agency.distinguishing_word;
  const wordTitles = finite(word?.this_year_titles);
  const awardCount = finite(awards?.value);
  const priorAwards = finite(awards?.prior_year?.value);
  const newcomers = Array.isArray(agency.vendors_new_to_agency?.value) ? agency.vendors_new_to_agency.value : [];
  const vendorTotal = finite(agency.vendors_new_to_agency?.vendor_total);
  const absence = agency.vendor_longest_absence?.value;
  const currentTotal = finite(printed?.value);

  const headline = headlineFor(agency, year);

  const openClause = edition.status === 'open' && edition.read_through && edition.open_until
    ? ` This edition was read on ${formatDate(edition.read_through)} and stays open through ${formatDate(edition.open_until)}.`
    : '';
  const lede = `In ${year}, the ${names.full} printed award notices.${openClause}`;

  if (currentTotal != null) {
    const moneyPanel = usePanel('money', [{
      label: 'Printed award total',
      rule: printed.rule,
      requestIds: printed.request_ids,
      count: printed.count,
      peer: (other) => formatMoney(other.printed_award_total?.value),
    }]);
    const moneyShare = sharePhrase(agency.award_money_share?.value);
    const noticeShare = sharePhrase(agency.award_notice_share?.value);
    const sharePanel = usePanel('shares', [
      agency.award_money_share?.value ? {
        label: 'Share of City award money',
        rule: agency.award_money_share.rule,
        requestIds: agency.award_money_share.request_ids,
        count: agency.award_money_share.count,
        peer: (other) => sharePhrase(other.award_money_share?.value),
      } : null,
      agency.award_notice_share?.value ? {
        label: 'Share of City award notices',
        rule: agency.award_notice_share.rule,
        requestIds: agency.award_notice_share.request_ids,
        count: agency.award_notice_share.count,
        peer: (other) => sharePhrase(other.award_notice_share?.value),
      } : null,
    ].filter(Boolean));
    const history = (printed.history || []).filter((row) => finite(row.value) != null && finite(row.year) != null);
    const max = history.reduce((peak, row) => Math.max(peak, row.value), 0);
    const bars = history.map((row) => {
      const width = max > 0 ? Math.max(2, Math.round((row.value / max) * 100)) : 0;
      return `<li><span>${esc(String(row.year))}</span><span class="year-review-bar" style="width:${width}%"></span><span> ${esc(formatMoney(row.value))}</span></li>`;
    }).join(' ');
    const rank = finite(agency.rank_by_award_money?.value);
    const rankSentence = rank == null ? '' : ` ${names.short} ranks ${rank} among agencies by printed award money.`;
    const shareSentence = [moneyShare ? `${moneyShare} of the City's printed award money` : '', noticeShare ? `${noticeShare} of the City's award notices` : '']
      .filter(Boolean)
      .join(', and ');
    sections.push(`<section class="year-review-section"><h2>${esc(names.short)} printed ${esc(formatMoney(currentTotal))} in awards</h2><p>${figure(formatMoney(currentTotal), moneyPanel.id, moneyPanel.linked)} is the printed award total.${shareSentence ? ` That is ${figure(shareSentence, sharePanel.id, sharePanel.linked)}.` : ''}${esc(rankSentence)} ${esc(TERM_NOTE)}</p>${bars ? `<ul class="year-review-bars">${bars}</ul>` : ''}</section>`);
  }

  if (word?.value) {
    const wordPanel = usePanel('word', [{
      label: 'Word in award titles',
      rule: word.rule,
      requestIds: word.request_ids,
      count: word.count,
      peer: (other) => (other.distinguishing_word?.value ? displayWord(other.distinguishing_word.value) : ''),
    }]);
    const average = word.prior_three_year_average;
    const averageText = average && finite(average.numerator) != null && finite(average.denominator) != null
      ? ` The three prior years account for ${average.numerator} titles over ${average.denominator} years.`
      : '';
    sections.push(`<section class="year-review-section"><h2>${esc(displayWord(word.value))} is the word that stands out in award titles</h2><p>${figure(displayWord(word.value), wordPanel.id, wordPanel.linked)} is in ${esc(countNoun(wordTitles, 'title'))} this year.${esc(averageText)}</p></section>`);
  }

  if (half != null) {
    const halfPanel = usePanel('half', [{
      label: 'Vendors for half the money',
      rule: agency.vendors_for_half_the_money.rule,
      requestIds: agency.vendors_for_half_the_money.request_ids,
      count: agency.vendors_for_half_the_money.count,
      peer: (other) => {
        const value = finite(other.vendors_for_half_the_money?.value);
        return value == null ? '' : countNoun(value, 'vendor');
      },
    }]);
    const largest = finite(agency.largest_award?.value);
    const median = finite(agency.median_award?.value);
    const largestPanel = largest == null ? null : usePanel('largest', [{
      label: 'Largest award',
      rule: agency.largest_award.rule,
      requestIds: agency.largest_award.request_ids,
      count: agency.largest_award.count,
      peer: (other) => formatMoney(other.largest_award?.value),
    }]);
    const medianPanel = median == null ? null : usePanel('median', [{
      label: 'Median award',
      rule: agency.median_award.rule,
      requestIds: agency.median_award.request_ids,
      count: agency.median_award.count,
      peer: (other) => formatMoney(other.median_award?.value),
    }]);
    const size = [
      largestPanel ? `The largest award was ${figure(formatMoney(largest), largestPanel.id, largestPanel.linked)}` : '',
      medianPanel ? `the typical award, the median above placeholder amounts, was ${figure(formatMoney(median), medianPanel.id, medianPanel.linked)}` : '',
    ].filter(Boolean).join(', and ');
    const halfVerb = half === 1 ? 'accounts' : 'account';
    sections.push(`<section class="year-review-section"><h2>${esc(countNoun(half, 'vendor'))} reached at least half the money</h2><p>${figure(countNoun(half, 'vendor'), halfPanel.id, halfPanel.linked)} ${halfVerb} for at least half of the printed award money.${size ? ` ${size}.` : ''}</p></section>`);
  }

  const most = agency.vendor_most_years?.value;
  const showVendors = newcomers.length || most?.vendor || absence?.vendor || absence?.years_since_previous;
  if (showVendors) {
    const lines = [];
    if (agency.vendors_new_to_agency && (newcomers.length || finite(agency.vendors_new_to_agency.count) === 0)) {
      const named = newcomers.map((entry) => (entry?.name_withheld || !entry?.vendor ? 'a person whose name is not printed' : displayVendor(entry.vendor)));
      const freshPanel = usePanel('new-vendors', [{
        label: 'Vendors new to the agency',
        rule: agency.vendors_new_to_agency.rule,
        requestIds: agency.vendors_new_to_agency.request_ids,
        count: agency.vendors_new_to_agency.count,
        peer: (other) => {
          const list = other.vendors_new_to_agency?.value;
          return Array.isArray(list) ? countNoun(list.length, 'vendor') : '';
        },
      }]);
      const listed = named.length ? ` ${named.join(', ')}.` : '';
      lines.push(`${figure(countNoun(newcomers.length, 'vendor'), freshPanel.id, freshPanel.linked)} ${newcomers.length === 1 ? 'was' : 'were'} new to the agency.${listed}`);
    }
    if (most?.vendor || most?.name_withheld) {
      const who = most.name_withheld || !most.vendor ? 'A person whose name is not printed' : displayVendor(most.vendor);
      const yearsPanel = usePanel('most-years', [{
        label: 'Vendor seen in the most years',
        rule: agency.vendor_most_years.rule,
        requestIds: agency.vendor_most_years.request_ids,
        count: agency.vendor_most_years.count,
        peer: (other) => {
          const value = other.vendor_most_years?.value;
          return finite(value?.years) == null ? '' : countNoun(value.years, 'year');
        },
      }]);
      lines.push(`${esc(who)} appears in ${figure(countNoun(most.years, 'year'), yearsPanel.id, yearsPanel.linked)}.`);
    }
    if (finite(absence?.years_since_previous) != null) {
      const who = absence.name_withheld || !absence.vendor ? 'A person whose name is not printed' : displayVendor(absence.vendor);
      const backPanel = usePanel('returned', [{
        label: 'Vendor returning after the longest absence',
        rule: agency.vendor_longest_absence.rule,
        requestIds: agency.vendor_longest_absence.request_ids,
        count: agency.vendor_longest_absence.count,
        peer: (other) => {
          const value = other.vendor_longest_absence?.value;
          return finite(value?.years_since_previous) == null ? '' : countNoun(value.years_since_previous, 'year');
        },
      }]);
      lines.push(`${esc(who)} has an award from ${esc(names.short)} again after ${figure(countNoun(absence.years_since_previous, 'year'), backPanel.id, backPanel.linked)}.`);
    }
    if (lines.length) {
      sections.push(`<section class="year-review-section"><h2>Vendors new to the agency, and vendors who have been here before</h2><p>${lines.join(' ')}</p></section>`);
    }
  }

  const sealedBids = finite(agency.competitive_sealed_bids?.value);
  const sealedProposals = finite(agency.competitive_sealed_proposals?.value);
  if (sealedBids != null || sealedProposals != null) {
    const parts = [];
    if (sealedBids != null) {
      const bidPanel = usePanel('sealed-bids', [{
        label: 'Competitive sealed bids',
        rule: agency.competitive_sealed_bids.rule,
        requestIds: agency.competitive_sealed_bids.request_ids,
        count: agency.competitive_sealed_bids.count,
        peer: (other) => {
          const value = finite(other.competitive_sealed_bids?.value);
          return value == null ? '' : countNoun(value, 'award');
        },
      }]);
      const sentence = sealedBids === 1 ? '1 award was a competitive sealed bid' : `${sealedBids} awards were competitive sealed bids`;
      parts.push(figure(sentence, bidPanel.id, bidPanel.linked));
    }
    if (sealedProposals != null) {
      const proposalPanel = usePanel('sealed-proposals', [{
        label: 'Competitive sealed proposals',
        rule: agency.competitive_sealed_proposals.rule,
        requestIds: agency.competitive_sealed_proposals.request_ids,
        count: agency.competitive_sealed_proposals.count,
        peer: (other) => {
          const value = finite(other.competitive_sealed_proposals?.value);
          return value == null ? '' : countNoun(value, 'award');
        },
      }]);
      const sentence = sealedProposals === 1 ? '1 award was a competitive sealed proposal' : `${sealedProposals} awards were competitive sealed proposals`;
      parts.push(figure(sentence, proposalPanel.id, proposalPanel.linked));
    }
    sections.push(`<section class="year-review-section"><h2>How many awards were competed</h2><p>${parts.join('. ')}.</p></section>`);
  }

  const mwbe = finite(agency.mwbe_noncompetitive_small_purchases?.value);
  if (mwbe != null) {
    const mwbePanel = usePanel('mwbe', [{
      label: 'M/WBE noncompetitive small purchases',
      rule: agency.mwbe_noncompetitive_small_purchases.rule,
      requestIds: agency.mwbe_noncompetitive_small_purchases.request_ids,
      count: agency.mwbe_noncompetitive_small_purchases.count,
      peer: (other) => {
        const value = finite(other.mwbe_noncompetitive_small_purchases?.value);
        return value == null ? '' : countNoun(value, 'purchase');
      },
    }]);
    const mwbeTotal = finite(agency.mwbe_noncompetitive_small_purchase_total?.value);
    const totalSentence = mwbeTotal != null ? ` Together they printed ${esc(formatMoney(mwbeTotal))}.` : '';
    sections.push(`<section class="year-review-section"><h2>M/WBE noncompetitive small purchases</h2><p>${figure(countNoun(mwbe, 'award'), mwbePanel.id, mwbePanel.linked)} ${mwbe === 1 ? 'was an' : 'were'} M/WBE noncompetitive small ${mwbe === 1 ? 'purchase' : 'purchases'}.${totalSentence}</p></section>`);
  }

  const busiest = agency.busiest_day?.value;
  if (busiest?.date && finite(busiest.notices) != null) {
    const dayPanel = usePanel('busiest', [{
      label: 'Busiest day',
      rule: agency.busiest_day.rule,
      requestIds: agency.busiest_day.request_ids,
      count: agency.busiest_day.count,
      peer: (other) => {
        const value = other.busiest_day?.value;
        if (!value?.date || finite(value.notices) == null) return '';
        return `${formatDate(value.date)} (${countNoun(value.notices, 'notice')})`;
      },
    }]);
    const index = weekdayIndex(busiest.date);
    const dayName = index == null ? '' : WEEKDAYS[index];
    const cells = WEEKDAYS.map((name, cell) => `<td>${cell === index ? esc(countNoun(busiest.notices, 'notice')) : ''}</td>`).join('');
    const heads = WEEKDAYS.map((name) => `<th scope="col">${name}</th>`).join('');
    sections.push(`<section class="year-review-section"><h2>${esc(dayName)}, ${esc(formatDate(busiest.date))} was the busiest day</h2><p>${figure(`${formatDate(busiest.date)}, with ${countNoun(busiest.notices, 'notice')}`, dayPanel.id, dayPanel.linked)}.</p><table class="year-review-week"><caption>Notices on the busiest day, set on its weekday</caption><thead><tr>${heads}</tr></thead><tbody><tr>${cells}</tr></tbody></table></section>`);
  }

  const bids = agency.bid_resolution;
  if (bids) {
    const answered = finite(bids.prior_year_open_answered?.value);
    const unanswered = finite(bids.prior_year_open_unanswered?.value);
    const leftOpen = finite(bids.this_year_unanswered?.value);
    const priorBits = [];
    if (answered != null) {
      const answeredPanel = usePanel('answered', [{
        label: 'Last year\'s open bids that were awarded',
        rule: bids.prior_year_open_answered.rule,
        requestIds: bids.prior_year_open_answered.request_ids,
        count: bids.prior_year_open_answered.count,
        peer: (other) => {
          const value = finite(other.bid_resolution?.prior_year_open_answered?.value);
          return value == null ? '' : countNoun(value, 'bid');
        },
      }]);
      priorBits.push(`${figure(countNoun(answered, 'bid'), answeredPanel.id, answeredPanel.linked)} still open at the end of ${year - 1} ${answered === 1 ? 'was' : 'were'} awarded in ${year}`);
    }
    if (unanswered != null) {
      const unansweredPanel = usePanel('still-open', [{
        label: 'Last year\'s open bids without an award notice',
        rule: bids.prior_year_open_unanswered.rule,
        requestIds: bids.prior_year_open_unanswered.request_ids,
        count: bids.prior_year_open_unanswered.count,
        peer: (other) => {
          const value = finite(other.bid_resolution?.prior_year_open_unanswered?.value);
          return value == null ? '' : countNoun(value, 'bid');
        },
      }]);
      priorBits.push(`${figure(countNoun(unanswered, 'bid'), unansweredPanel.id, unansweredPanel.linked)} from ${year - 1} ${unanswered === 1 ? 'has' : 'have'} no matching award notice`);
    }
    if (priorBits.length) {
      sections.push(`<section class="year-review-section"><h2>What became of last year\'s open bids</h2><p>${priorBits.join('. ')}. ${esc(OPEN_NOTE)}</p></section>`);
    }
    if (leftOpen != null) {
      const leftPanel = usePanel('left-open', [{
        label: 'Bids this edition leaves open',
        rule: bids.this_year_unanswered.rule,
        requestIds: bids.this_year_unanswered.request_ids,
        count: bids.this_year_unanswered.count,
        peer: (other) => {
          const value = finite(other.bid_resolution?.this_year_unanswered?.value);
          return value == null ? '' : countNoun(value, 'bid');
        },
      }]);
      const note = priorBits.length ? '' : ` ${esc(OPEN_NOTE)}`;
      sections.push(`<section class="year-review-section"><h2>Bids this edition leaves open</h2><p>${figure(countNoun(leftOpen, 'bid'), leftPanel.id, leftPanel.linked)} from ${year} ${leftOpen === 1 ? 'has' : 'have'} no matching award notice.${note}</p></section>`);
    }
    const wait = finite(bids.wait_to_award?.value);
    if (wait != null) {
      const waitPanel = usePanel('wait', [{
        label: 'Usual wait from bid to award',
        rule: bids.wait_to_award.rule,
        requestIds: bids.wait_to_award.request_ids,
        count: bids.wait_to_award.count,
        peer: (other) => {
          const value = finite(other.bid_resolution?.wait_to_award?.value);
          return value == null ? '' : countNoun(value, 'day');
        },
      }]);
      sections.push(`<section class="year-review-section"><h2>The wait from bid to award</h2><p>Among matched bids, the usual wait from a bid to its award was ${figure(countNoun(wait, 'day'), waitPanel.id, waitPanel.linked)}.</p></section>`);
    }
  }

  const article = `<article class="year-review" data-agency-id="${esc(names.id)}" data-year="${esc(year)}"><h1>${esc(headline)}</h1><p>${esc(lede)}</p>${sections.join('')}${panels.join('')}</article>`;
  return { headline, article, names, year };
}

export function renderAgencyYearReview(input) {
  return build(input).article;
}

export function buildAgencyYearReview(input) {
  return build(input);
}

const FIRST_PUBLISHED_YEAR = 2024;

function indexListsAgency(index, agencyId) {
  const agencies = index?.agencies;
  if (!Array.isArray(agencies)) return false;
  for (let cursor = 0; cursor < agencies.length; cursor += 1) {
    if (agencies[cursor]?.agency_id === agencyId) return true;
  }
  return false;
}

/**
 * Read the published year indexes through the current year and the one
 * agency-year object. Returns null when that agency-year is not published.
 */
export async function loadAgencyYearReview(readJson, currentYear, year, canonicalId) {
  const last = Number(currentYear);
  if (!canonicalId || !Number.isInteger(year) || !Number.isInteger(last)) return null;
  if (year < FIRST_PUBLISHED_YEAR || year > last) return null;
  const indexes = [];
  for (let candidate = FIRST_PUBLISHED_YEAR; candidate <= last; candidate += 1) {
    const payload = await readJson(`/data/agency-year-in-review/${candidate}.json`);
    indexes.push(payload && Number(payload.year) === candidate && Array.isArray(payload.agencies) ? payload : null);
  }
  let index = null;
  const publishedYears = [];
  for (let cursor = 0; cursor < indexes.length; cursor += 1) {
    const payload = indexes[cursor];
    if (!indexListsAgency(payload, canonicalId)) continue;
    publishedYears.push(Number(payload.year));
    if (Number(payload.year) === year) index = payload;
  }
  if (!index) return null;
  const object = await readJson(`/data/agency-year-in-review/${year}/${encodeURIComponent(canonicalId)}.json`);
  if (!object?.agency || object.agency.agency_id !== canonicalId) return null;
  const publishedAgencies = [];
  for (let cursor = 0; cursor < index.agencies.length; cursor += 1) {
    const row = index.agencies[cursor];
    if (!row?.agency_id) continue;
    const identity = canonicalAgency(row.agency_name || row.agency_id);
    publishedAgencies.push({ id: row.agency_id, name: row.agency_name || identity.canonical_name || row.agency_id });
  }
  return { object, index, publishedYears, publishedAgencies };
}

/** Canonical address for one published agency-year. */
export function agencyYearReviewPath(agencyId, year) {
  return `/agencies/${encodeURIComponent(agencyId)}/${year}-year-in-review/`;
}

/** Canonical address of an agency edition's share image. */
export function agencyYearReviewSharePath(agencyId, year) {
  return `${agencyYearReviewPath(agencyId, year)}share.svg`;
}

/** Canonical address of the City-wide edition for one published year. */
export function cityYearReviewPath(year) {
  return `/agencies/${year}-year-in-review/`;
}

/** Canonical address of the City-wide edition's share image. */
export function cityYearReviewSharePath(year) {
  return `${cityYearReviewPath(year)}share.svg`;
}

/**
 * A reviewed agency id, or null. Short names resolve only through the
 * reviewed alias list. An unmatched spelling is left unresolved.
 */
export function reviewedAgencyId(value) {
  let raw = String(value || '').trim();
  try { raw = decodeURIComponent(raw); } catch { return null; }
  if (!raw || raw.length > 320 || raw.includes('/')) return null;
  const resolved = resolveAgencyIdentity(raw, { lobbyingShortNames: true });
  if (!resolved?.matched || !resolved.canonical_id) return null;
  return resolved.canonical_id;
}

function switchLinks(items) {
  return items.filter(Boolean).map((item) => {
    const current = item.current ? ' aria-current="page"' : '';
    return `<a href="${esc(item.href)}"${current}>${esc(item.label)}</a>`;
  }).join('');
}

function editionSwitch(built, input) {
  const years = Array.isArray(input?.publishedYears) ? input.publishedYears : [];
  const agencies = Array.isArray(input?.publishedAgencies) ? input.publishedAgencies : [];
  const yearLinks = switchLinks(years.map((year) => ({
    href: agencyYearReviewPath(built.names.id, year),
    label: String(year),
    current: Number(year) === Number(built.year),
  })));
  const agencyLinks = switchLinks(agencies.map((row) => ({
    href: row?.id ? agencyYearReviewPath(row.id, built.year) : '',
    label: row?.name || row?.id || '',
    current: row?.id === built.names.id,
  })));
  if (!yearLinks && !agencyLinks) return '';
  return `<nav class="year-review-switch" aria-label="Editions">${yearLinks}${agencyLinks}</nav>`;
}

export function renderAgencyYearReviewDocument(input) {
  const built = build(input);
  const path = agencyYearReviewPath(built.names.id, built.year);
  const headline = esc(built.headline);
  const image = esc(`https://cityscroll.org${agencyYearReviewSharePath(built.names.id, built.year)}`);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${headline} · CityScroll</title><meta name="description" content="${headline}"><meta name="robots" content="noindex"><meta property="og:title" content="${headline}"><meta property="og:description" content="${headline}"><meta property="og:image" content="${image}"><meta name="twitter:title" content="${headline}"><meta name="twitter:description" content="${headline}"><meta name="twitter:image" content="${image}"><link rel="canonical" href="https://cityscroll.org${path}">${renderCivicDocumentAssets('/')}<link rel="stylesheet" href="/agency_year_review.css"></head><body><a class="skip" href="#main">Skip to content</a>${renderCivicDocumentMast({})}<main id="main" tabindex="-1">${editionSwitch(built, input)}${built.article}</main>${renderNodeFooter({})}</body></html>`;
}

const CITY_NAME = 'The City of New York';
const PUBLIC_ORIGIN = 'https://cityscroll.org';

/**
 * Read the published year indexes through the current year and return the one
 * requested, with its exact served bytes. Returns null when that year's index
 * is not published.
 */
export async function loadCityYearReview(readBytes, currentYear, year, firstYear = FIRST_PUBLISHED_YEAR) {
  const last = Number(currentYear);
  if (!Number.isInteger(year) || !Number.isInteger(last)) return null;
  if (year < firstYear || year > last) return null;
  const publishedYears = [];
  let index = null;
  let indexBytes = null;
  for (let candidate = firstYear; candidate <= last; candidate += 1) {
    const bytes = await readBytes(`/data/agency-year-in-review/${candidate}.json`);
    if (!bytes) continue;
    let payload = null;
    try { payload = JSON.parse(new TextDecoder().decode(bytes)); } catch { payload = null; }
    if (!payload || Number(payload.year) !== candidate || !Array.isArray(payload.agencies)) continue;
    publishedYears.push(candidate);
    if (candidate === year) {
      index = payload;
      indexBytes = bytes;
    }
  }
  if (!index) return null;
  return { index, indexBytes, publishedYears };
}

// One extreme: the agency that leads the City on one measure. A tie goes to
// the agency whose id comes first in the alphabet, so the page and the verify
// gate always name the same agency.
function pickExtreme(candidates, direction) {
  let best = null;
  for (const row of candidates) {
    if (!best) {
      best = row;
      continue;
    }
    if (row.value !== best.value) {
      const wins = direction === 'max' ? row.value > best.value : row.value < best.value;
      if (wins) best = row;
    } else if (String(row.agency.agency_id) < String(best.agency.agency_id)) {
      best = row;
    }
  }
  return best;
}

function extremeSentence(key, winner, year) {
  const agency = winner.agency;
  const names = namesFor(agency);
  const link = `<a href="${esc(`${agencyYearReviewPath(names.id, year)}#${panelId(names.id, year, key)}`)}">${esc(names.short)}</a>`;
  switch (key) {
    case 'money':
      return `${link} printed ${num(formatMoney(winner.value))} in awards.`;
    case 'new-vendors':
      return `${num(String(winner.fresh))} of the ${num(countNoun(winner.total, 'vendor'))} with an award from ${link} were new to the agency, the largest share among agencies with at least ${num('20')} new vendors.`;
    case 'half':
      return `${num(countNoun(winner.value, 'vendor'))} ${winner.value === 1 ? 'accounts' : 'account'} for at least half of the award money ${link} printed, the fewest among agencies.`;
    case 'returned':
      return `A vendor has an award from ${link} again after ${num(countNoun(winner.value, 'year'))}, the longest absence that ended.`;
    case 'busiest':
      return `${link} printed ${num(countNoun(winner.value, 'notice'))} on ${num(formatDate(winner.date))}, the busiest single day.`;
    case 'wait':
      return `Among matched bids, the usual wait from bid to award at ${link} was ${num(countNoun(winner.value, 'day'))}, the longest among agencies.`;
    case 'answered':
      return `${link} awarded ${num(String(winner.answered))} of the ${num(countNoun(winner.total, 'bid'))} it had left open at the end of ${num(String(year - 1))}, the largest share among agencies with at least ${num('10')} answered.`;
    case 'mwbe':
      return `${link} printed ${num(`${winner.value} M/WBE noncompetitive small ${winner.value === 1 ? 'purchase' : 'purchases'}`)}, the most among agencies.`;
    case 'median':
      return `The typical award from ${link} was ${num(formatMoney(winner.value))}, the largest among agencies.`;
    default:
      return '';
  }
}

const EXTREME_LABELS = {
  money: 'Most award money.',
  'new-vendors': 'New to the agency.',
  half: 'Half the money.',
  returned: 'Back after an absence.',
  busiest: 'Busiest day.',
  wait: 'Wait from bid to award.',
  answered: 'Open bids answered.',
  mwbe: 'M/WBE small purchases.',
  median: 'Typical award.',
};

function num(text) {
  return `<span class="year-review-value">${esc(text)}</span>`;
}

function cityExtremes(agencies, year) {
  const rows = Array.isArray(agencies) ? agencies.filter((row) => row && row.agency_id) : [];
  const winners = {
    money: pickExtreme(rows.map((agency) => ({ agency, value: finite(agency.printed_award_total?.value) })).filter((row) => row.value > 0), 'max'),
    'new-vendors': pickExtreme(rows.map((agency) => {
      const fresh = Array.isArray(agency.vendors_new_to_agency?.value) ? agency.vendors_new_to_agency.value.length : 0;
      const total = finite(agency.vendors_new_to_agency?.vendor_total);
      return { agency, value: total > 0 && fresh >= 20 ? fresh / total : null, fresh, total };
    }).filter((row) => row.value != null), 'max'),
    half: pickExtreme(rows.map((agency) => ({ agency, value: finite(agency.vendors_for_half_the_money?.value) })).filter((row) => row.value > 0), 'min'),
    returned: pickExtreme(rows.map((agency) => ({ agency, value: finite(agency.vendor_longest_absence?.value?.years_since_previous) })).filter((row) => row.value > 0), 'max'),
    busiest: pickExtreme(rows.map((agency) => ({ agency, value: finite(agency.busiest_day?.value?.notices), date: agency.busiest_day?.value?.date })).filter((row) => row.value > 0 && row.date), 'max'),
    wait: pickExtreme(rows.map((agency) => ({ agency, value: finite(agency.bid_resolution?.wait_to_award?.value) })).filter((row) => row.value > 0), 'max'),
    answered: pickExtreme(rows.map((agency) => {
      const answered = finite(agency.bid_resolution?.prior_year_open_answered?.value);
      const unanswered = finite(agency.bid_resolution?.prior_year_open_unanswered?.value);
      const total = (answered ?? 0) + (unanswered ?? 0);
      return { agency, value: answered >= 10 && total > 0 ? answered / total : null, answered, total };
    }).filter((row) => row.value != null), 'max'),
    mwbe: pickExtreme(rows.map((agency) => ({ agency, value: finite(agency.mwbe_noncompetitive_small_purchases?.value) })).filter((row) => row.value > 0), 'max'),
    median: pickExtreme(rows.map((agency) => ({ agency, value: finite(agency.median_award?.value) })).filter((row) => row.value > 0), 'max'),
  };
  return Object.keys(EXTREME_LABELS)
    .map((key) => {
      const winner = winners[key];
      if (!winner) return '';
      const sentence = extremeSentence(key, winner, year);
      if (!sentence) return '';
      return `<li><span class="year-review-extreme-label">${esc(EXTREME_LABELS[key])}</span> ${sentence}</li>`;
    })
    .filter(Boolean);
}

function formatCount(value) {
  const number = finite(value);
  if (number == null) return '';
  return String(Math.trunc(number)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function buildCity(input) {
  const index = input?.index || {};
  const year = finite(index.year);
  const agencies = Array.isArray(index.agencies) ? index.agencies.filter((row) => row && row.agency_id) : [];
  const headline = `${CITY_NAME} in ${year}.`;

  const sums = agencies.reduce((total, row) => ({
    notices: total.notices + (finite(row.notices?.value) ?? 0),
    awards: total.awards + (finite(row.awards?.value) ?? 0),
    money: total.money + (finite(row.printed_award_total?.value) ?? 0),
  }), { notices: 0, awards: 0, money: 0 });
  const openClause = index.status === 'open' && index.read_through && index.open_until
    ? ` The ${year} edition was read on ${formatDate(index.read_through)} and stays open through ${formatDate(index.open_until)}.`
    : ` The ${year} edition was read on ${formatDate(index.read_through)}.`;
  const lede = `In ${year}, the ${num(countNoun(agencies.length, 'agency', 'agencies'))} in this edition printed ${num(countNoun(sums.notices, 'notice'))}, including ${num(countNoun(sums.awards, 'award notice'))} with ${num(formatMoney(sums.money))} in awards.${openClause}`;

  const extremes = cityExtremes(agencies, year);
  const sections = [];
  if (extremes.length) {
    sections.push(`<section class="year-review-section"><h2>The year's extremes</h2><ul class="year-review-extremes">${extremes.join('')}</ul></section>`);
  }

  const listing = agencies.map((row) => {
    const names = namesFor(row);
    return `<li><a href="${esc(agencyYearReviewPath(names.id, year))}">${esc(headlineFor(row, year))}</a></li>`;
  }).filter(Boolean).join('');
  if (listing) {
    sections.push(`<section class="year-review-section"><h2>Every agency in the ${year} edition</h2><ul class="year-review-agencies">${listing}</ul></section>`);
  }

  const small = (Array.isArray(index.too_small) ? index.too_small : [])
    .filter((row) => row && row.agency_id && row.agency_name)
    .map((row) => `<a href="/agencies/${esc(row.agency_id)}/">${esc(row.agency_name)}</a>`);
  if (small.length) {
    const named = small.length === 1 ? small[0] : `${small.slice(0, -1).join(', ')} and ${small[small.length - 1]}`;
    sections.push(`<p class="year-review-small"><span class="year-review-extreme-label">Too small for their own article.</span> ${named}.</p>`);
  }

  const source = `<p class="year-review-source">Built from the <a href="${PUBLIC_ORIGIN}/data/agency-year-in-review/${year}.json">published ${year} index</a>.</p>`;
  const article = `<article class="year-review year-review-city" data-year="${esc(year)}"><h1>${esc(headline)}</h1><p>${lede}</p>${sections.join('')}${source}</article>`;
  return { headline, article, year };
}

function cityEditionSwitch(built, input) {
  const years = Array.isArray(input?.publishedYears) ? input.publishedYears : [];
  const links = switchLinks(years.map((year) => ({
    href: cityYearReviewPath(year),
    label: String(year),
    current: Number(year) === Number(built.year),
  })));
  if (!links) return '';
  return `<nav class="year-review-switch" aria-label="Editions">${links}</nav>`;
}

export function renderCityYearReviewDocument(input) {
  const built = buildCity(input);
  const path = cityYearReviewPath(built.year);
  const headline = esc(built.headline);
  const image = esc(`${PUBLIC_ORIGIN}${cityYearReviewSharePath(built.year)}`);
  const inputSha256 = typeof input?.inputSha256 === 'string' && /^[a-f0-9]{64}$/.test(input.inputSha256) ? input.inputSha256 : '';
  const buildCommit = typeof input?.buildCommit === 'string' && /^[a-f0-9]{40}$/.test(input.buildCommit) ? input.buildCommit : '';
  const provenance = `${inputSha256 ? `<meta name="input-sha256" content="${inputSha256}">` : ''}${buildCommit ? `<meta name="build-commit" content="${buildCommit}">` : ''}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${headline} · CityScroll</title><meta name="description" content="${headline}"><meta name="robots" content="noindex"><meta property="og:title" content="${headline}"><meta property="og:description" content="${headline}"><meta property="og:image" content="${image}"><meta name="twitter:title" content="${headline}"><meta name="twitter:description" content="${headline}"><meta name="twitter:image" content="${image}">${provenance}<link rel="canonical" href="${PUBLIC_ORIGIN}${path}">${renderCivicDocumentAssets('/')}<link rel="stylesheet" href="/agency_year_review.css"></head><body><a class="skip" href="#main">Skip to content</a>${renderCivicDocumentMast({})}<main id="main" tabindex="-1">${cityEditionSwitch(built, input)}${built.article}</main>${renderNodeFooter({})}</body></html>`;
}

// A share image prints the headline, the agency, and the year, and nothing
// else. It is rendered on request so no static file ships per edition.
function shareLines(text, maxChars) {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (line && candidate.length > maxChars) {
      lines.push(line);
      line = word;
    } else {
      line = candidate;
    }
  }
  if (line) lines.push(line);
  return lines.slice(0, 4);
}

export function renderYearReviewShareImage({ headline, agencyName, year }) {
  const headlineLines = shareLines(headline, 30);
  const agencyLines = shareLines(agencyName, 44);
  const blocks = [];
  let y = 130;
  for (const line of headlineLines) {
    blocks.push(`<text x="80" y="${y}" class="share-headline">${esc(line)}</text>`);
    y += 66;
  }
  y += 34;
  for (const line of agencyLines) {
    blocks.push(`<text x="80" y="${y}" class="share-agency">${esc(line)}</text>`);
    y += 46;
  }
  blocks.push(`<text x="80" y="560" class="share-year">${esc(String(year))}</text>`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630" role="img" aria-label="${esc(`${headline} ${agencyName} ${year}`)}"><style>
.share-headline { font: 600 54px "Iowan Old Style", Palatino, Georgia, serif; fill: #1b1b1b; }
.share-agency { font: 34px "Iowan Old Style", Palatino, Georgia, serif; fill: #444444; }
.share-year { font: 600 34px "Iowan Old Style", Palatino, Georgia, serif; fill: #1b1b1b; letter-spacing: 0.12em; }
</style><rect width="1200" height="630" fill="#ffffff"/><rect x="80" y="86" width="64" height="6" fill="#1b1b1b"/>${blocks.join('')}</svg>`;
}

export function renderCityYearReviewShareImage(year) {
  return renderYearReviewShareImage({ headline: `${CITY_NAME} in ${year}.`, agencyName: CITY_NAME, year });
}
