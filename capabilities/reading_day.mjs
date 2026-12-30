/**
 * The day a source was read, in New York, as December 28, 2026. A reading at
 * 11:37 PM in New York is already the next day in UTC, so cutting the date out
 * of the timestamp gives the wrong day.
 */
export const readingDay = (at) => new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "America/New_York" })
  .format(new Date(at.length === 10 ? `${at}T12:00:00Z` : at));
