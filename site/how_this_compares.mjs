/**
 * "How this compares" beside Connected records.
 *
 * The sentence is assembled from a comparison population this module does not
 * measure. A block renders only when an admission record exists and passed
 * for the same pinned release. A missing admission, a failed admission, or a
 * population that does not carry the measured finding renders nothing.
 */

import { humanDateText } from "./human_date.mjs";
import {
  COMPARISON_POPULATION_SCHEMA,
} from "./research_compare.mjs";

export const COMPARISON_ADMISSION_SCHEMA = "cityscroll.comparison_admission.v1";

const ENGLISH = Object.freeze({
  how_this_compares_heading: "How this compares",
  how_this_compares_registration: "Registered {subject_days} days after its start date. That is common: of {eligible} {group}, {matched} were registered after they started, and the middle one was {middle_days} days late.",
  how_this_compares_registration_share: "Registered {subject_days} days after its start date. Of {eligible} {group}, {matched} were registered after they started, and the middle one was {middle_days} days late.",
  how_this_compares_amount: "The registered amount is {subject_percent} percent higher than when it started. Of {eligible} {group}, {matched} grew, and the middle change was {middle_percent} percent.",
  how_this_compares_as_of: "Figures from",
  how_this_compares_group: "Open the group",
  how_this_compares_limits: "What this does not show",
  how_this_compares_limits_registration: "Late registration of renewals is the norm, so late alone is not a finding.",
  how_this_compares_limits_amount: "Pool limits on master agreements and purchases that start under $5,000 make percentage growth look large.",
  how_this_compares_group_renewals_and_extensions: "renewals and extensions",
  how_this_compares_group_purchases: "purchases",
  how_this_compares_excluded: "{count} left out {reason}.",
  how_this_compares_ex_missing_dates: "without usable dates",
  how_this_compares_ex_conflicting_prime_dates: "with conflicting dates",
  how_this_compares_ex_missing_amount: "without a usable amount",
  how_this_compares_ex_missing_subject_identity: "without a usable identifier",
  how_this_compares_ex_unresolved_agency_identity: "with an unresolved agency",
  how_this_compares_ex_invalid_amount: "with an unusable amount",
  how_this_compares_ex_not_eligible: "not eligible",
});

const EXCLUSION_KEYS = Object.freeze({
  missing_dates: "how_this_compares_ex_missing_dates",
  conflicting_prime_dates: "how_this_compares_ex_conflicting_prime_dates",
  missing_amount: "how_this_compares_ex_missing_amount",
  missing_subject_identity: "how_this_compares_ex_missing_subject_identity",
  unresolved_agency_identity: "how_this_compares_ex_unresolved_agency_identity",
  invalid_amount: "how_this_compares_ex_invalid_amount",
  not_eligible: "how_this_compares_ex_not_eligible",
});

function esc(value) {
  return String(value ?? "").replace(/[<>&"']/g, (char) => ({
    "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;",
  }[char]));
}

function translateWith(translate, key, vars) {
  const fallback = ENGLISH[key] || "";
  const raw = typeof translate === "function" ? translate(key, vars) : fallback;
  const text = raw && raw !== key ? String(raw) : fallback;
  return text.replace(/\{(\w+)\}/g, (_, name) => (vars && vars[name] != null ? String(vars[name]) : ""));
}

function formatCount(value, lang) {
  const locale = lang === "zh-Hans" ? "zh-Hans" : (lang || "en");
  return new Intl.NumberFormat(locale).format(value);
}

function groupHrefDescribes(href, population) {
  let url;
  try {
    url = new URL(href, "https://cityscroll.org");
  } catch {
    return false;
  }
  return url.searchParams.get("eligible") === String(population.eligible_count)
    && url.searchParams.get("release") === population.observation.release;
}

function admissionPassed(admission, population) {
  if (!admission || admission.schema !== COMPARISON_ADMISSION_SCHEMA) return false;
  if (admission.status !== "passed") return false;
  const release = String(admission.release || "").trim();
  return release.length > 0 && release === population.observation?.release;
}

/**
 * The section, or "" when the admission record is missing or did not pass.
 * Counts, the middle figure, and the release date are read from the population
 * the comparison module already returned. The subject name is not written.
 */
export function renderHowThisComparesSection({
  population = null,
  admission = null,
  lang = "en",
  translate = null,
} = {}) {
  if (!population || population.schema !== COMPARISON_POPULATION_SCHEMA) return "";
  if (population.state !== "supported") return "";
  if (!admissionPassed(admission, population)) return "";
  const reader = population.reader;
  const observedOn = population.observation?.observed_on;
  const release = population.observation?.release;
  if (!reader || !observedOn || !release || !population.peer_set_href) return "";
  if (!groupHrefDescribes(population.peer_set_href, population)) return "";
  if (!Number.isInteger(population.eligible_count) || !Number.isInteger(population.matched_count)) return "";

  const t = (key, vars) => translateWith(translate, key, vars);
  const dateText = humanDateText(observedOn, { lang });
  if (!dateText || dateText === observedOn) return "";
  const group = t(`how_this_compares_group_${reader.group}`);
  const eligible = formatCount(population.eligible_count, lang);
  const matched = formatCount(population.matched_count, lang);
  const majority = population.matched_count * 2 >= population.eligible_count;
  let sentenceKey = null;
  let sentenceVars = null;
  if (reader.pattern === "registration_lag") {
    sentenceKey = majority ? "how_this_compares_registration" : "how_this_compares_registration_share";
    sentenceVars = {
      subject_days: formatCount(reader.subject_days, lang),
      middle_days: formatCount(reader.middle_days, lang),
      eligible,
      matched,
      group,
    };
  } else if (reader.pattern === "amount_change") {
    sentenceKey = "how_this_compares_amount";
    sentenceVars = {
      subject_percent: formatCount(reader.subject_percent, lang),
      middle_percent: formatCount(reader.middle_percent, lang),
      eligible,
      matched,
      group,
    };
  } else {
    return "";
  }
  const limitsKey = reader.pattern === "registration_lag"
    ? "how_this_compares_limits_registration"
    : "how_this_compares_limits_amount";
  const exclusions = (population.exclusions || []).flatMap((entry) => {
    const reasonKey = EXCLUSION_KEYS[entry?.reason];
    if (!reasonKey || !Number.isInteger(entry.count) || entry.count < 1) return [];
    return [`<li>${esc(t("how_this_compares_excluded", {
      count: formatCount(entry.count, lang),
      reason: t(reasonKey),
    }))}</li>`];
  }).join("");
  const limitsBody = `<p data-i18n="${limitsKey}">${esc(t(limitsKey))}</p>`
    + (exclusions ? `<ul class="how-this-compares-exclusions">${exclusions}</ul>` : "");
  return `<section class="how-this-compares" id="how-this-compares" data-how-this-compares="1" data-eligible="${population.eligible_count}" data-matched="${population.matched_count}" data-release="${esc(release)}" data-observed-on="${esc(observedOn)}" aria-labelledby="how-this-compares-heading">`
    + `<h2 id="how-this-compares-heading" data-i18n="how_this_compares_heading">${esc(t("how_this_compares_heading"))}</h2>`
    + `<p class="how-this-compares-sentence">${esc(t(sentenceKey, sentenceVars))}</p>`
    + `<p class="how-this-compares-as-of"><span data-i18n="how_this_compares_as_of">${esc(t("how_this_compares_as_of"))}</span> `
    + `<time datetime="${esc(observedOn)}">${esc(dateText)}</time>.</p>`
    + `<p class="how-this-compares-links">`
    + `<a class="how-this-compares-group" data-i18n="how_this_compares_group" href="${esc(population.peer_set_href)}">${esc(t("how_this_compares_group"))}</a> `
    + `<a class="how-this-compares-limits" data-i18n="how_this_compares_limits" href="#how-this-compares-limits">${esc(t("how_this_compares_limits"))}</a>`
    + `</p>`
    + `<div class="how-this-compares-limits-panel" id="how-this-compares-limits">${limitsBody}</div>`
    + `</section>`;
}
