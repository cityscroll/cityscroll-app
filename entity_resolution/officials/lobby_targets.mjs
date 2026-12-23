// Free-text lobbyist_targets parser (influence-graph research method port).
//
// "NYC Council Members Gale Brewer - District No. 6; ..." →
//   [{ key: "GALE BREWER", display: "NYC Council Members Gale Brewer" }, ...]
// Pure, deterministic, no network.

import { foldPersonText } from "./person_name.mjs";
import { resolveAgencyIdentity } from "../../site/agency_identity.mjs";

const TGT_SPLIT = /[;\n]/;
const TGT_DISTRICT = /\s*-\s*District.*$/i;
const TGT_NOISE = /\b(NYC|NEW YORK CITY|COUNCIL|MEMBERS?|THE)\b/gi;
const TGT_NONALPHA = /[^A-Z ]/g;

const clean = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

/**
 * Parse a City Clerk eLobbyist `lobbyist_targets` blob into target entities.
 * @param {string|null|undefined} blob
 * @returns {Array<{ key: string, display: string }>}
 */
export function parseLobbyTargets(blob) {
  const seen = new Set();
  const out = [];
  for (const rawPart of String(blob ?? "").split(TGT_SPLIT)) {
    const part = clean(rawPart.replace(TGT_DISTRICT, ""));
    if (!part) continue;
    let key = foldPersonText(part);
    key = key.replace(TGT_NOISE, " ");
    key = key.replace(TGT_NONALPHA, " ");
    key = key.replace(/\s+/g, " ").trim();
    if (key.length < 4 || seen.has(key)) continue;
    seen.add(key);
    out.push({ key, display: clean(part).slice(0, 80) });
  }
  return out;
}

/** Heuristic: person-shaped lobby target (Council members, Speaker, BP, Mayor). */
export function isPersonShapedLobbyTarget(display) {
  const text = clean(display);
  if (!text) return false;
  if (/\b(Department of|Commission on|Authority|Board of Education)\b/i.test(text)) {
    return false;
  }
  return /\b(Council Members?|Speaker|Borough President|Mayor)\b/i.test(text)
    || /^[A-Z][a-z]+(?:\s+[A-Z]\.?)?(?:\s+[A-Z][a-z'\-]+)+$/.test(text);
}

const COUNCIL_PREFIX = /^(?:(?:NYC|New York City|City)\s+Council|Council)\b\s*(?:[-–—:]\s*)?/i;
const COUNCIL_MEMBER = /^(?:Members?|Speaker)\b\s*(?:[-–—:]\s*)?/i;
const COUNCIL_STAFF = /^(?:(?:Committee|Central|Member|Council|District|Legislative)\s+)?Staff\b\s*(?:[-–—:]\s*)?/i;
const COUNCIL_DISTRICT = /\s*[-–—,]\s*District\s*(?:No\.?\s*|#\s*)?(\d{1,2})\s*$/i;
const OFFICIAL_TITLE = /^(?:Speaker|(?:Deputy\s+)?Mayor|Borough President|Public Advocate|Comptroller)\b(?:\s*[-–—:]\s*|\s+|$)/i;
const AGENCY_SHORT_NAME = /^(.+?)\s+\(([A-Z][A-Z0-9+&./ -]{1,15})\)(?:\s+|$)(.*)$/i;
const AGENCY_WORD = /\b(?:department|dept\.?|administration|agency|authority|commission|office|board|corporation)\b/i;
const PERSON_NAME = /^[\p{L}][\p{L}\p{M}.'’\-]*(?:[ \t]+[\p{L}][\p{L}\p{M}.'’\-]*)+$/u;

function namedPerson(value) {
  const name = clean(value);
  return PERSON_NAME.test(name) && !AGENCY_WORD.test(name) && !/\b(?:all|various|unknown|staff|members?|district)\b/i.test(name)
    ? { person: name }
    : {};
}

function councilTarget(display, council) {
  const district = COUNCIL_DISTRICT.exec(council);
  const roleText = council.replace(COUNCIL_DISTRICT, "");
  const staff = COUNCIL_STAFF.exec(roleText);
  const member = COUNCIL_MEMBER.exec(roleText);
  const role = staff || member;
  return {
    kind: staff ? "council_staff" : member ? "council_member" : "unresolved",
    display,
    ...(role ? namedPerson(roleText.slice(role[0].length)) : {}),
    ...(district ? { district: Number(district[1]) } : {}),
  };
}

function typeLobbyTarget(display) {
  const text = clean(display);
  const council = COUNCIL_PREFIX.exec(text);
  if (council) return councilTarget(display, text.slice(council[0].length));

  const short = AGENCY_SHORT_NAME.exec(text);
  if (short) {
    const [, name, shortName, tail] = short;
    const byName = resolveAgencyIdentity(name);
    const byShortName = resolveAgencyIdentity(shortName, { lobbyingShortNames: true });
    if (byShortName.matched || shortName === shortName.toUpperCase()) {
      const conflict = byName.matched && byShortName.matched && byName.canonical_id !== byShortName.canonical_id;
      const agency = byName.matched ? byName : byShortName;
      const evidence = { display, short_name: shortName, ...namedPerson(tail) };
      return agency.matched && !conflict
        ? { kind: "agency", ...evidence, agency: publicAgencyIdentity(agency) }
        : { kind: "unresolved", ...evidence, agency_shaped: true };
    }
  }

  const official = OFFICIAL_TITLE.exec(text);
  if (official && !AGENCY_WORD.test(text)) {
    return { kind: "other_official", display, ...namedPerson(text.slice(official[0].length)) };
  }
  const agency = resolveAgencyIdentity(text, { lobbyingShortNames: true });
  if (agency.matched) return { kind: "agency", display, agency: publicAgencyIdentity(agency) };
  return AGENCY_WORD.test(text)
    ? { kind: "unresolved", display, agency_shaped: true }
    : { kind: "unresolved", display };
}

function publicAgencyIdentity({ canonical_id, canonical_name }) {
  return { canonical_id, canonical_name };
}

/** Keep one typed result per nonempty segment, in the order printed. */
export function parseTypedLobbyTargets(blob) {
  return String(blob ?? "").split(TGT_SPLIT).map((part) => part.trim()).filter(Boolean).map(typeLobbyTarget);
}
