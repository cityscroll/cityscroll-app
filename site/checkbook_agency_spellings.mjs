// Reviewed Checkbook spellings the shared identity does not recognise. Checkbook prints agency names
// in its own style ("Health and Hospitals Corporation"), so a name the City Record group list never
// saw is read here against the body the City Record calls the same thing. Each row is a reviewed
// statement of identity, not a similarity match; a Checkbook name absent from this list and from the
// engine's reviewed groups keeps its own minted id and is published as not reviewed.
export const CHECKBOOK_SPELLING_REVIEW = Object.freeze({
  'Health and Hospitals Corporation': Object.freeze({
    agency_id: 'nyc-health-hospitals',
    agency_name: 'NYC Health + Hospitals',
    basis: 'The engine already routes the longer form "NYC Health and Hospitals Corporation" to this id; Checkbook prints the same public benefit corporation without the NYC prefix.',
  }),
  'City University of New York': Object.freeze({
    agency_id: 'city-university',
    agency_name: 'City University',
    basis: 'The City Record prints the body as "City University"; Checkbook spells out the full name. The separate "City University Construction Fund" is not mapped.',
  }),
});

/** The page id of an agency a contract names, given the id its name resolves to. */
export function contractAgencyId(name, resolvedId) {
  const spelling = String(name ?? '').trim();
  return Object.hasOwn(CHECKBOOK_SPELLING_REVIEW, spelling) ? CHECKBOOK_SPELLING_REVIEW[spelling].agency_id : resolvedId;
}
