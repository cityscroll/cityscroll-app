// Count and kind of what is new ("3 new bids"), for digest headings and subjects.
// Shared by the outbound email (worker) and the on-site rollup preview, so the two
// cannot word the same news differently. Pure: no I/O.

export const NEWS_STRINGS = Object.freeze({
  en: Object.freeze({
    digest_news_bids_one: "{n} new bid",                  digest_news_bids_many: "{n} new bids",
    digest_news_awards_one: "{n} new award",              digest_news_awards_many: "{n} new awards",
    digest_news_meetings_one: "{n} new meeting",          digest_news_meetings_many: "{n} new meetings",
    digest_news_rules_one: "{n} new rule notice",         digest_news_rules_many: "{n} new rule notices",
    digest_news_property_one: "{n} new property notice",  digest_news_property_many: "{n} new property notices",
    digest_news_projects_one: "{n} new land use project", digest_news_projects_many: "{n} new land use projects",
    digest_news_exams_one: "{n} new exam",                digest_news_exams_many: "{n} new exams",
    digest_news_mandates_one: "{n} new mandate",          digest_news_mandates_many: "{n} new mandates",
    digest_news_district_one: "{n} new district update",  digest_news_district_many: "{n} new district updates",
    digest_news_matters_one: "{n} new Council matter update", digest_news_matters_many: "{n} new Council matter updates",
    digest_news_contracts_one: "{n} new contract",        digest_news_contracts_many: "{n} new contracts",
    digest_news_notices_one: "{n} new notice",            digest_news_notices_many: "{n} new notices",
    digest_news_updates_one: "{n} new update",            digest_news_updates_many: "{n} new updates",
    digest_news_forecasts_one: "{n} forecast",            digest_news_forecasts_many: "{n} forecasts",
  }),
  es: Object.freeze({
    digest_news_bids_one: "{n} licitación nueva",           digest_news_bids_many: "{n} licitaciones nuevas",
    digest_news_awards_one: "{n} adjudicación nueva",       digest_news_awards_many: "{n} adjudicaciones nuevas",
    digest_news_meetings_one: "{n} reunión nueva",          digest_news_meetings_many: "{n} reuniones nuevas",
    digest_news_rules_one: "{n} aviso de reglas nuevo",     digest_news_rules_many: "{n} avisos de reglas nuevos",
    digest_news_property_one: "{n} aviso de propiedad nuevo", digest_news_property_many: "{n} avisos de propiedad nuevos",
    digest_news_projects_one: "{n} proyecto de uso de suelo nuevo", digest_news_projects_many: "{n} proyectos de uso de suelo nuevos",
    digest_news_exams_one: "{n} examen nuevo",              digest_news_exams_many: "{n} exámenes nuevos",
    digest_news_mandates_one: "{n} mandato nuevo",          digest_news_mandates_many: "{n} mandatos nuevos",
    digest_news_district_one: "{n} novedad del distrito",   digest_news_district_many: "{n} novedades del distrito",
    digest_news_matters_one: "{n} novedad de asuntos del Concejo", digest_news_matters_many: "{n} novedades de asuntos del Concejo",
    digest_news_contracts_one: "{n} contrato nuevo",        digest_news_contracts_many: "{n} contratos nuevos",
    digest_news_notices_one: "{n} aviso nuevo",             digest_news_notices_many: "{n} avisos nuevos",
    digest_news_updates_one: "{n} novedad",                 digest_news_updates_many: "{n} novedades",
    digest_news_forecasts_one: "{n} pronóstico",            digest_news_forecasts_many: "{n} pronósticos",
  }),
});

function newsNoun(row, kind) {
  const itemKind = kind === "district" ? "district" : kind;
  if (kind !== "district" && (itemKind === "council-matter" || row.matter_update_key || row.council_matter_watch?.update_key)) return "matters";
  if (row.procurement_id && !row.request_id) {
    return /solicitation/i.test(String(row.primary_stage || "")) ? "bids" : "contracts";
  }
  if (row.notice_role === "intent_to_award" || /^Intent to Award$/i.test(String(row.type_of_notice_description || ""))) {
    return "notices";
  }
  return {
    rfp: "bids",
    award: "awards",
    meetings: "meetings",
    rules: "rules",
    property: "property",
    rezone: "projects",
    exam: "exams",
    obligation: "mandates",
    district: "district",
    "council-matter": "matters",
  }[itemKind] || "notices";
}

export function newsNounFor(groups = []) {
  const nouns = new Set();
  for (const { rows = [], kind } of groups) for (const row of rows) nouns.add(newsNoun(row, kind));
  if (nouns.size === 1) return [...nouns][0];
  const procurement = [...nouns].every((noun) => noun === "bids" || noun === "contracts" || noun === "notices");
  return procurement ? "notices" : "updates";
}

function newsPhrase(lang, noun, n) {
  const strings = NEWS_STRINGS[lang] || NEWS_STRINGS.en;
  return strings[`digest_news_${noun}_${n === 1 ? "one" : "many"}`].replace("{n}", String(n));
}

/** "3 new bids", "1 new meeting", optionally "& 2 forecasts". */
export function newsHeadline({ count, noun = "notices", forecasts = 0, lang = "en" }) {
  const parts = [];
  if (count > 0 || !forecasts) parts.push(newsPhrase(lang, noun, count));
  if (forecasts > 0) parts.push(newsPhrase(lang, "forecasts", forecasts));
  return parts.join(" & ");
}
