/**
 * Windowed lists: render a bounded first page of an already filtered result and
 * reveal the rest on request.
 *
 * Search, filters and counts keep reading the complete result; only the markup
 * written to the page is windowed. The window restarts at one page whenever the
 * caller's key (the filters that produced the result) changes, and grows by one
 * page each time the reader asks for more.
 */

export const LIST_WINDOW_STEP = 25;

/**
 * One window per list. The first page is `first` rows (default one step) and each
 * request for more adds `step`; `resolve(key)` restarts it when the filters change.
 */
export function createListWindow(step = LIST_WINDOW_STEP, first = step) {
  let current = null;
  let shown = first;
  return {
    step,
    resolve(key) {
      if (key !== current) {
        current = key;
        shown = first;
      }
      return shown;
    },
    more() {
      shown += step;
      return shown;
    },
    get shown() { return shown; },
  };
}

function takeRows(rows, budget) {
  const list = Array.isArray(rows) ? rows : [];
  return list.length <= budget ? list : list.slice(0, Math.max(0, budget));
}

// A ranked result keeps its group order; groups are cut at the budget and a
// group left with no rows is dropped, so no empty heading is written.
function takeRanking(ranking, budget) {
  if (!ranking) return { ranking, used: 0 };
  let left = Math.max(0, budget);
  const groups = [];
  for (const group of ranking.groups || []) {
    if (left <= 0) break;
    const rows = takeRows(group.rows, left);
    if (!rows.length) continue;
    left -= rows.length;
    groups.push(rows === group.rows ? group : { ...group, rows });
  }
  return { ranking: { ...ranking, groups }, used: Math.max(0, budget) - left };
}

/**
 * Cut the upcoming list and then the past list to one shared row budget.
 *
 * `upcoming` and `past` are the entry arrays; `upcomingRanking` and
 * `pastRanking` are their optional grouped orderings (a ranked list renders
 * from its groups, so the groups are windowed too). Returns the windowed
 * arrays, how many rows are written, and how many are held back.
 */
export function windowLists({ upcoming = [], past = [], upcomingRanking = null, pastRanking = null } = {}, budget = LIST_WINDOW_STEP) {
  const total = (upcoming?.length || 0) + (past?.length || 0);
  let left = Math.max(0, Math.floor(budget));
  const upcomingTake = takeRows(upcoming, left);
  left -= upcomingTake.length;
  const pastTake = takeRows(past, left);
  left -= pastTake.length;
  const upcomingRanked = takeRanking(upcomingRanking, upcomingTake.length);
  const pastRanked = takeRanking(pastRanking, pastTake.length);
  const rendered = upcomingTake.length + pastTake.length;
  return {
    upcoming: upcomingTake,
    past: pastTake,
    upcomingRanking: upcomingRanked.ranking,
    pastRanking: pastRanked.ranking,
    rendered,
    total,
    remaining: total - rendered,
  };
}

/**
 * The button that reveals the next page, or "" when nothing is held back.
 * `win` is the result of windowLists(); `t` and `format` are the page's own
 * translation and number formatting, so the label follows the reader's language.
 */
export function showMoreMarkup(win, step, { t, format = String, escape = String, kind = "list" } = {}) {
  const remaining = win?.remaining || 0;
  if (!(remaining > 0) || typeof t !== "function") return "";
  const label = t("list_show_more", { n: String(Math.min(remaining, step)), remaining: format(remaining) });
  return `<div class="list-show-more" data-list-show-more-row="${escape(kind)}"><button type="button" class="act" data-list-show-more="${escape(kind)}">${escape(label)}</button></div>`;
}

/**
 * Wire the show-more button inside `root`. The click grows the window, repaints
 * through `rerender`, and returns focus to the first newly revealed card so a
 * keyboard reader continues where the list continues.
 */
export function bindShowMore(root, win, listWindow, rerender, cardSelector = "article", kind = "list") {
  const button = root?.querySelector?.(`[data-list-show-more="${kind}"]`);
  if (!button) return;
  button.addEventListener("click", async () => {
    listWindow.more();
    await rerender();
    const next = root.querySelectorAll(cardSelector)[win.rendered];
    const target = next?.querySelector?.("a, button") || next;
    target?.focus?.();
  });
}
