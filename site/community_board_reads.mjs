/**
 * When the community boards' calendars were read. Each board keeps its own
 * calendar, so the collection is only as new as the board read longest ago.
 */

/**
 * The boards whose site refuses a program. The list is closed. A board is left
 * out of the date only while the last reading met an anti-bot page,
 * and only for a week after it. A reading that succeeds ends it.
 */
export const UNREADABLE_BOARDS = Object.freeze(["manhattan-cb-05"]);
/** The answers that are a wall, in plain words. An error, a bare refusal or a timeout is not one. */
export const BOARD_WALLS = Object.freeze({ challenge_html: "an anti-bot check" });
const MEASURED_WITHIN_MS = 7 * 86_400_000;

const time = (value) => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null);
const oldest = (values) => (values.some((value) => time(value) === null)
  ? null
  : values.reduce((held, value) => (held === null || time(value) < time(held) ? value : held), null));

/** One line for each fault in the closed list, as measured by the index a reading wrote. */
export function unreadableBoardFaults(coverage, nowMs, listed = UNREADABLE_BOARDS) {
  const byBoard = new Map(coverage.map((row) => [row.board_id, row.meetings]));
  return listed.flatMap((id) => {
    const meetings = byBoard.get(id);
    if (!meetings) return [`${id} is listed and is not a board we hold`];
    const measured = time(meetings.wall?.measured_at);
    if (measured === null) return [`${id} is listed without a measured anti-bot page`];
    if (time(meetings.last_read_at) > measured) return [`${id} is listed and was read after it was measured`];
    return nowMs - measured > MEASURED_WITHIN_MS ? [`${id} was last measured more than a week ago`] : [];
  });
}

/**
 * The summary an answer about meetings carries: the board read longest ago, and
 * each listed board with the day of its copy and of the refusal. Null when the
 * index was written before each board's own date was kept.
 */
export function communityBoardReads(coverage, listed = UNREADABLE_BOARDS) {
  if (!Array.isArray(coverage) || !coverage.length || !coverage.every((row) => "last_read_at" in (row.meetings || {}))) return null;
  const refused = coverage.filter((row) => listed.includes(row.board_id) && BOARD_WALLS[row.meetings.wall?.reason]
    && !(time(row.meetings.last_read_at) > time(row.meetings.wall.measured_at)));
  const read = coverage.filter((row) => !refused.includes(row));
  return {
    oldest_read_at: oldest(read.map((row) => row.meetings.last_read_at)),
    boards_read: read.length,
    not_read: refused.map(({ board_name: name, meetings }) => ({
      board: name, copy_from: meetings.last_read_at, measured_at: meetings.wall.measured_at, reason: BOARD_WALLS[meetings.wall.reason],
    })),
  };
}

/** The date of the whole collection. A refusal measured more than a week ago no longer excuses a board. */
export function communityBoardsReadOn(reads, nowMs) {
  const lapsed = reads.not_read.filter((board) => !(nowMs - time(board.measured_at) <= MEASURED_WITHIN_MS));
  return oldest([reads.oldest_read_at, ...lapsed.map((board) => board.copy_from)]);
}
