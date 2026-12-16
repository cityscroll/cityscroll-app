// Regression floors for build-time City Record notice richness. The City Record
// acquisition serves a rolling forward window, so which individual meetings are
// materialized changes every day; only the population is stable enough to gate a
// deploy on. Both numbers sit well under the observed population -- on
// 2026-09-05 the live window materialized 39 eligible notices of which 29
// carried both a notice body and a rich signal, and the 2026-08-14 snapshot
// carried 16 of 20 -- because they are a regression floor that catches a silent
// collapse of the notice enrichment seam, not a target to grow toward.
const MIN_RICH_CITY_RECORD_MEETINGS = 10;
const MIN_RICH_CITY_RECORD_SHARE = 0.5;

function hasNoticeBody(row) {
  return [row.additional_description_1, row.additional_description_2, row.other_info_1, row.other_info_2, row.other_info_3]
    .some((value) => String(value || "").trim());
}

function hasRichSignal(row) {
  return [row.street_address_1, row.building_name, row.contact_name, row.contact_phone, row.email, row.document_links, row.source_links]
    .some((value) => Array.isArray(value) ? value.length > 0 : String(value || "").trim());
}

export function isRichMeetingNotice(row) {
  return hasNoticeBody(row) && hasRichSignal(row);
}

// Check the incoming population before it replaces the last verified input.
// The shared model applies the same rule again after normalization and joins.
export function assertNoticeRichness(materialized) {
  const rich = materialized.filter(isRichMeetingNotice);
  if (rich.length < MIN_RICH_CITY_RECORD_MEETINGS) {
    throw new Error(
      `City Record carries notice richness for only ${rich.length} of ${materialized.length} materialized City Record meetings (floor ${MIN_RICH_CITY_RECORD_MEETINGS})`,
    );
  }
  if (rich.length / materialized.length < MIN_RICH_CITY_RECORD_SHARE) {
    throw new Error(
      `only ${rich.length} of ${materialized.length} materialized City Record meetings carry notice richness (floor ${Math.round(MIN_RICH_CITY_RECORD_SHARE * 100)}%)`,
    );
  }
  return { materialized: materialized.length, rich: rich.length };
}
