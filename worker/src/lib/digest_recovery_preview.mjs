// Offline review only. Inputs are a single account's outstanding items with
// account-local watch aliases and a fresh, complete open-solicitation snapshot.
// Deliberately has no transport, credentials, mutation callbacks or signed links.
const day = 86400000;
const escape = value => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const deadline = new Intl.DateTimeFormat("en-US", {
  month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: "UTC",
});

// City Record floating timestamps already express New York wall time. Use UTC
// only as a stable calendar for comparisons and formatting, never shift the hour.
function localTime(value) {
  if (!/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:00(?:\.000)?$/.test(value)) return null;
  const clock = value.slice(0, 19).replace(" ", "T");
  const time = Date.parse(clock + "Z");
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(clock) ? time : null;
}

export function previewWeeklyRecovery(account, notices, edition) {
  const start = Date.parse(edition + "T00:00:00Z");
  if (!Number.isFinite(start) || new Date(start).getUTCDay() !== 1
      || new Date(start).toISOString().slice(0, 10) !== edition) {
    throw new Error("expected a Monday edition date");
  }
  const skip = reason => ({ reason, ids: [], omitted: account.items.length });
  if (account.eligible !== true || !Array.isArray(account.holds) || account.holds.length) return skip("held");
  if (account.reserved !== 0) return skip("unresolved");
  if (!account.items.length) return skip("quiet");
  const last = Date.parse(account.lastSent);
  if (!Number.isFinite(last) || start - last < 14 * day) return skip("recent-or-unknown");
  const watches = new Set(account.watches.filter(w => w.id && w.active === true && w.freq === "weekly"
    && w.lang === "en" && w.lens === "money").map(w => w.id));
  const open = new Map();
  for (const row of notices) {
    open.set(row.request_id, open.has(row.request_id) ? null : row);
  }
  const matches = new Map();
  let linked = false;
  for (const x of account.items) {
    if (!watches.has(x.watch) || x.item_kind !== "rfp" || x.lens !== "money" || x.revision !== false) continue;
    linked = true;
    const id = x.requestId;
    const source = open.get(id);
    const time = localTime(x.due);
    // Leave at least a day after the morning edition for a response.
    if (typeof id !== "string" || !/^\d{11}$/.test(id) || !source || time == null || time < start + 1.5 * day
        || time !== localTime(source.due_date) || !x.title?.trim() || x.title !== source.short_title
        || !x.agency?.trim() || x.agency !== source.agency_name) continue;
    matches.set(id, { id, time, title: x.title, agency: x.agency,
      due: deadline.format(time) + " ET", url: "https://a856-cityrecord.nyc.gov/RequestDetail/" + id });
  }
  const chosen = [...matches.values()].sort((a, b) => a.time - b.time || a.id.localeCompare(b.id)).slice(0, 3);
  if (!chosen.length) return skip(linked ? "no-current-match" : "no-matching-watch");
  const count = chosen.length;
  const subject = count === 1 ? "One open opportunity from your CityScroll search"
    : count + " open opportunities from your CityScroll searches";
  const intro = "We missed some weekly updates. We’re sorry for the gap. We’ve kept this edition short and left out past deadlines. Your weekly schedule stays the same.";
  const footer = "You’re receiving this because you saved a weekly search on CityScroll.";
  const actions = "Manage searches   ·   Pause   ·   Unsubscribe";
  const html = `<div lang="en" style="max-width:560px;margin:auto;font:16px/1.55 Arial,sans-serif;color:#173433">
    <strong>CityScroll &nbsp; · &nbsp; Weekly contracts</strong><p>${intro}</p>
    ${chosen.map(x => `<div style="border-top:1px solid #c8d9d5;padding:16px 0">
      <div style="font-size:14px">${escape(x.agency)}</div>
      <a style="display:block;color:#075f58;font-size:19px;font-weight:bold;margin:4px 0" href="${x.url}">${escape(x.title)}</a>
      <strong>Due ${x.due}</strong></div>`).join("")}
    <div style="border-top:1px solid #c8d9d5;font-size:14px"><p>${footer}</p>${actions}</div></div>`;
  const text = ["CityScroll · Weekly contracts", intro,
    ...chosen.map(x => [x.agency, x.title, "Due " + x.due, x.url].join("\n")), footer, actions].join("\n\n");
  return { reason: "preview", ids: chosen.map(x => x.id), omitted: account.items.length - count, subject, html, text };
}
