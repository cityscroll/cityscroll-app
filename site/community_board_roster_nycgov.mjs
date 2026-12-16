/**
 * nyc.gov community-board members pages.
 *
 * One page family: `/site/<slug>/about/board-members.page` inside the city
 * template (`about-description`). Two content shapes are published inside that
 * family: officer and member cards (`span4` + `strong`), and a member list
 * (`li`). A page that is not this family is a different layout, not a guess.
 */

const CONTROL = /[\u0000-\u001f\u007f]/g;

export const NYC_GOV_BOARD_MEMBERS_LAYOUT = "nyc-gov-board-members";

const NAMED_ENTITY = Object.freeze({
  amp: "&",
  nbsp: " ",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  ndash: " - ",
  mdash: " - ",
  quot: "\"",
  apos: "'",
  uacute: "ú",
  ntilde: "ñ",
  aacute: "á",
  eacute: "é",
  iacute: "í",
  oacute: "ó",
  uuml: "ü",
  auml: "ä",
  ouml: "ö",
  egrave: "è",
  agrave: "à",
  ccedil: "ç",
  iuml: "ï",
});

function decodeEntities(value) {
  return String(value)
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(Number.parseInt(code, 16)))
    .replace(/&([a-z]+);/gi, (match, name) => NAMED_ENTITY[name.toLowerCase()] || match);
}

function clean(value, max = 300) {
  return decodeEntities(String(value ?? ""))
    .replace(CONTROL, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function linesOf(html) {
  return String(html || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:div|p|li|h1)>/gi, "\n")
    .split("\n")
    .map((line) => clean(line))
    .filter(Boolean);
}

/** The about-description region, including nested cards. Null when this is not the city template. */
export function nycGovAboutDescription(html) {
  const source = String(html || "");
  const start = source.search(/<div\b[^>]*class="[^"]*\babout-description\b[^"]*"[^>]*>/i);
  if (start < 0) return null;
  const openEnd = source.indexOf(">", start);
  const tag = /<\/?div\b[^>]*>/gi;
  tag.lastIndex = openEnd + 1;
  let depth = 1;
  let match;
  while ((match = tag.exec(source))) {
    if (match[0].startsWith("</")) depth -= 1;
    else depth += 1;
    if (depth === 0) return source.slice(openEnd + 1, match.index);
  }
  return null;
}

/** Members URL for an nyc.gov community-board site, or null when the site is another family. */
export function nycGovBoardMembersUrl(website) {
  let url;
  try {
    url = new URL(String(website || ""));
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (!/(^|\.)nyc\.gov$/i.test(url.hostname)) return null;
  const slug = url.pathname.match(/\/site\/([a-z0-9-]+)(?:\/|$)/i)?.[1];
  if (!slug) return null;
  return `https://www.nyc.gov/site/${slug.toLowerCase()}/about/board-members.page`;
}

function sectionHtml(source, heading) {
  const pattern = new RegExp(`<h1[^>]*>\\s*${heading}\\s*</h1>([\\s\\S]*?)(?=<h1\\b|$)`, "gi");
  let best = "";
  for (const match of source.matchAll(pattern)) {
    const body = match[1] || "";
    if (body.length > best.length) best = body;
  }
  return best;
}

function cardPeople(section) {
  const people = [];
  for (const card of section.matchAll(/<div\b[^>]*class="[^"]*\bspan4\b[^"]*"[^>]*>([\s\S]*?)<\/div>/gi)) {
    const body = card[1];
    if (!/<strong\b/i.test(body)) continue;
    const name = clean((body.match(/<strong\b[^>]*>([\s\S]*?)<\/strong>/i) || [])[1] || "");
    if (!name || name.length < 3 || !/[A-Za-z]/.test(name)) continue;
    const rest = body.replace(/<strong\b[^>]*>[\s\S]*?<\/strong>/i, " ");
    const roles = linesOf(rest).filter((line) => line !== name);
    people.push({ name, roles });
  }
  return people;
}

function listPeople(section) {
  const people = [];
  for (const item of section.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)) {
    const raw = item[1];
    const lines = /<br\b/i.test(raw) ? linesFromBlock(raw) : [raw];
    for (const line of lines) {
      const person = personFromRosterLine(line);
      if (person) people.push(person);
    }
  }
  return people;
}

/**
 * Parse one nyc.gov board-members page.
 * Returns null when the document is not this layout family.
 */
export function parseNycGovBoardMembersHtml(html) {
  const source = nycGovAboutDescription(html);
  if (source == null) return null;
  const officers = cardPeople(sectionHtml(source, "Board Officers"));
  const members = cardPeople(sectionHtml(source, "Board Members"));
  const publicMembers = cardPeople(sectionHtml(source, "Public Members"));
  const listed = listPeople(sectionHtml(source, "Board Members"));
  const shape = (officers.length || members.length || publicMembers.length) ? "cards" : listed.length ? "list" : null;
  if (shape) {
    return {
      layout: NYC_GOV_BOARD_MEMBERS_LAYOUT,
      shape,
      officers: shape === "cards" ? officers : [],
      members: shape === "cards" ? members : listed,
      public_members: shape === "cards" ? publicMembers : [],
    };
  }
  return parseHeadingRoster(source);
}

const OFFICER_HEADING = /officer/i;
const PUBLIC_HEADING = /public member/i;
const MEMBER_HEADING = /member/i;

/** Divi "team member" cards: a name heading plus a position line. */
export function parseDiviTeamMembersHtml(html) {
  const source = String(html || "");
  const people = [];
  for (const block of source.matchAll(/<h4 class="et_pb_module_header">([\s\S]*?)<\/h4>\s*<p class="et_pb_member_position">([\s\S]*?)<\/p>/gi)) {
    const name = clean(block[1], 80);
    const role = clean(block[2], 80);
    if (name) people.push({ name, roles: role ? [role] : [] });
  }
  if (people.length < 3) return null;
  const officers = [];
  const members = [];
  for (const person of people) {
    const role = boardRoleFromTitle(person.roles[0] || "");
    if (role && role !== "district_manager") officers.push(person);
    else members.push(person);
  }
  return {
    layout: "divi-team-members",
    shape: "cards",
    officers,
    members,
    public_members: [],
  };
}

/** A break-separated or list roster that is not the nyc.gov card template. */
export function parseBrBoardMembersHtml(html) {
  const source = String(html || "");
  if (nycGovAboutDescription(source)) return null;
  const parsed = parseHeadingRoster(source);
  const count = (parsed?.officers?.length || 0) + (parsed?.members?.length || 0) + (parsed?.public_members?.length || 0);
  if (!parsed || count < 5) return null;
  return { ...parsed, layout: "board-members-lines" };
}

function parseHeadingRoster(source) {
  const pattern = /<h[12][^>]*>\s*([^<]+?)\s*<\/h[12]>([\s\S]*?)(?=<h[12]\b|$)/gi;
  const officers = [];
  const members = [];
  const publicMembers = [];
  for (const match of source.matchAll(pattern)) {
    const heading = clean(match[1], 80);
    const people = peopleFromSection(match[2] || "");
    if (!people.length) continue;
    if (PUBLIC_HEADING.test(heading)) publicMembers.push(...people);
    else if (OFFICER_HEADING.test(heading)) officers.push(...people);
    else if (MEMBER_HEADING.test(heading)) members.push(...people);
  }
  if (!officers.length && !members.length && !publicMembers.length) return null;
  return {
    layout: NYC_GOV_BOARD_MEMBERS_LAYOUT,
    shape: "lines",
    officers,
    members,
    public_members: publicMembers,
  };
}

const CHAIR = /^(chair|chairperson|board chair)$/i;
const OFFICER = /(vice[-\s]?chair|treasurer|secretary|parliamentarian|parlementarian|sgt\.?[-\s]?at[-\s]?arms|sergeant|member-at-large|asst\.?\s+secretary|assistant\s+secretary)/i;
const STAFF = /district manager/i;

export function boardRoleFromTitle(title) {
  const text = clean(title, 120);
  if (!text) return null;
  if (STAFF.test(text)) return "district_manager";
  if (CHAIR.test(text)) return "board_chair";
  if (OFFICER.test(text)) return "board_officer";
  return null;
}

const ROLE_LABEL = /^(chairperson|chair|district manager|(?:1st|2nd|first|second)\s+vice[-\s]?chair(?:person)?|vice[-\s]?chair(?:person)?|treasurer|(?:correspondence |recording |asst\.? |assistant )?secretary|parliamentarian|sgt\.?[-\s]?at[-\s]?arms|sergeant at arms|member-at-large)$/i;
const NOT_A_PERSON = /^(board members|committee members|open records|members|elected officers|executive officers|executive committee|table of contents|committee assignments|regional assignments|committees|our district|resources|contact us|officers|board chair|vice chair|board oversight|quick links|get in touch|new york)$/i;
const NAME_STOPWORD = /^(committee|committees|contents|hours|services|environment|executive|resources|district|design|marketing|members|assignments|officers|contact|oversight|taskforce|subway|avenue|links|york)$/i;

function nameTokens(value) {
  return clean(value, 80).split(/\s+/).filter(Boolean);
}

function acceptableNameTokens(value) {
  const words = nameTokens(value);
  if (words.length < 1 || words.length > 4) return false;
  return words.every((word) => /^[\p{L}][\p{L}.'’\-]*$/u.test(word) && !NAME_STOPWORD.test(word.replace(/[.'’]/g, "")));
}

/** "Last, First" on a roster line is the same person, published as first then last. */
function displayPersonName(value) {
  let name = clean(value, 80).replace(/^Hon\.?\s+/i, "");
  let suffix = "";
  const suffixMatch = name.match(/^(.*?),\s*((?:jr|sr|ii|iii|iv)\.?)$/i);
  if (suffixMatch) {
    name = clean(suffixMatch[1], 80);
    suffix = `, ${suffixMatch[2]}`;
  }
  const parts = name.split(/\s*,\s*/);
  if (parts.length === 2 && acceptableNameTokens(parts[0]) && acceptableNameTokens(parts[1]) && !boardRoleFromTitle(parts[1]) && !ROLE_LABEL.test(parts[1])) {
    name = `${parts[1]} ${parts[0]}`;
  }
  return `${name}${suffix}`;
}

function acceptablePersonName(value) {
  const name = displayPersonName(value);
  if (!name || name.length > 60) return false;
  const withoutSuffix = name.replace(/,\s*(?:jr|sr|ii|iii|iv)\.?$/i, "");
  if (!/^[\p{L}][\p{L}.'’\- ]{1,70}$/u.test(withoutSuffix)) return false;
  const words = withoutSuffix.split(/\s+/);
  if (words.length < 2 || words.length > 5) return false;
  return words.every((word) => !NAME_STOPWORD.test(word.replace(/[.'’]/g, "")));
}

function personRecord(name, roles) {
  const personName = displayPersonName(name);
  if (NOT_A_PERSON.test(personName) || !acceptablePersonName(personName)) return null;
  return { name: personName, roles: roles.map((role) => clean(role, 80)).filter(Boolean) };
}

/** One roster line from a list, a break-separated paragraph, or a one-line div. */
export function personFromRosterLine(line) {
  let text = clean(line, 240);
  if (!text || /document\.|addEventListener|function\s|www\.|https?:|@|\{/.test(text)) return null;
  if (/\d{1,2}:\d{2}/.test(text) || /^view our\b/i.test(text) || /^web design\b/i.test(text)) return null;
  const extras = [];
  const peeled = text.match(/^(.*)\(([^()]*)\)\s*$/);
  if (peeled && clean(peeled[1], 80).length >= 3) {
    text = clean(peeled[1], 160);
    extras.push(...peeled[2].split(/\s*;\s*/).map((part) => clean(part, 80)).filter(Boolean));
  }
  if (!text || NOT_A_PERSON.test(text) || ROLE_LABEL.test(text)) return null;
  const labeled = text.match(/^([^:]{3,40}):\s+(.{3,80})$/);
  if (labeled && ROLE_LABEL.test(labeled[1])) return personRecord(labeled[2], [labeled[1], ...extras]);
  const dashed = text.split(/\s+[–—-]\s+/);
  if (dashed.length >= 2 && clean(dashed[0], 80).length >= 3) {
    const role = clean(dashed.slice(1).join(" "), 80);
    if (boardRoleFromTitle(role) || ROLE_LABEL.test(role)) return personRecord(dashed[0], [role, ...extras]);
  }
  const comma = text.match(/^([^,]{2,80}),\s+(.+)$/);
  if (comma) {
    const rest = clean(comma[2], 80);
    if (/^(jr|sr|ii|iii|iv)\.?$/i.test(rest)) return personRecord(text, extras);
    if (boardRoleFromTitle(rest) || ROLE_LABEL.test(rest)) return personRecord(comma[1], [rest, ...extras]);
    if (/^[A-Z][A-Za-z'.’-]+(?:\s+[A-Z][A-Za-z'.’-]+){0,2}$/.test(rest) && !boardRoleFromTitle(rest)) {
      return personRecord(text, extras);
    }
    return personRecord(comma[1], [rest, ...extras]);
  }
  return personRecord(text, extras);
}

function linesFromBlock(html) {
  return String(html || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|h1|h2)>/gi, "\n")
    .split("\n")
    .map((line) => clean(line, 160))
    .filter(Boolean);
}

function peopleFromSection(body) {
  const people = [];
  const seen = new Set();
  const push = (person) => {
    if (!person) return;
    const key = person.name.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    people.push(person);
  };
  if (/<li\b/i.test(body)) {
    for (const item of body.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)) push(personFromRosterLine(item[1]));
  }
  if (/<br\b/i.test(body)) {
    for (const line of linesFromBlock(body)) push(personFromRosterLine(line));
  }
  const paragraphs = [...body.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)].map((match) => clean(match[1], 160));
  if (paragraphs.filter((line) => line && line.length <= 80).length >= 5) {
    for (const line of paragraphs) push(personFromRosterLine(line));
  }
  for (const item of body.matchAll(/<div\b[^>]*>([^<]{3,80})<\/div>/gi)) push(personFromRosterLine(item[1]));
  return people;
}

/** Split "Land Use (Chair)" into the committee label and whether the person chairs it. */
export function committeeAssignment(line) {
  const text = clean(line, 200);
  if (!text || boardRoleFromTitle(text)) return null;
  const labeledChair = text.match(/^(?:co-)?chair(?:person)?,\s+(.+)$/i);
  if (labeledChair) return { name: clean(labeledChair[1]), chairs: true };
  const chair = text.match(/^(.*?)\s*\((chair|chairperson)\)\s*$/i);
  if (chair && !/vice/i.test(chair[2]) && !/vice\s*chair/i.test(text)) {
    return { name: clean(chair[1]), chairs: true };
  }
  const vice = text.match(/^(.*?)\s*\(vice[-\s]?chair(?:person)?\)\s*$/i);
  if (vice) return { name: clean(vice[1]), chairs: false };
  return { name: text, chairs: false };
}

export function committeeSlug(name) {
  const slug = clean(name, 160)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || null;
}
