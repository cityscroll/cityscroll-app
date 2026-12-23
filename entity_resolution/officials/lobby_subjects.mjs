const SUBJECT_KEYS = new Map([
  ["budget", "budget"],
  ["procurement", "procurement"],
  ["local legislation", "local_legislation"],
  ["determination regarding real property", "real_property"],
  ["determination of board or commission", "board_or_commission"],
  ["rule", "rule"],
  ["resolution", "resolution"],
  ["state issue", "state_issue"],
  ["city council oversight hearing", "oversight_hearing"],
]);

// These other printed labels delimit activities too. Their text stays in
// the filing's source column, outside the nine supported subject categories.
const OTHER_LABELS = [
  "pension funds and retirement systems",
  "mayoral executive order",
  "federal issue",
  "rate making proceeding",
  "gaming",
  "city council executive budget hearing",
];
const ACTIVITY_START = new RegExp(
  "(?:^|,)\\s*(" + [...SUBJECT_KEYS.keys(), ...OTHER_LABELS].join("|") + ")\\s*[-–—]\\s*",
  "gi",
);

/** Read labelled activities without splitting commas inside their details. */
export function parseLobbySubjects(blob) {
  const text = String(blob ?? "");
  const starts = [...text.matchAll(ACTIVITY_START)];
  const subjects = [];
  for (const [index, start] of starts.entries()) {
    const key = SUBJECT_KEYS.get(start[1].toLowerCase());
    if (!key) continue;
    const detail = text.slice(start.index + start[0].length, starts[index + 1]?.index).trim();
    subjects.push({ key, detail });
  }
  return subjects;
}
