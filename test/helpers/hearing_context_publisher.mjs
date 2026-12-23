/**
 * A board's web site in memory, for the hearing context acquirer.
 *
 * It serves exactly the addresses the acquisition plan asks for. Each document
 * is a distinct byte string that starts like a PDF, and `extractText` and
 * `extractWordBoxes` answer from those bytes, so no PDF tool runs.
 */
import { HEARING_CONTEXT_PLAN } from "../../tools/acquire_community_board_hearing_context.mjs";

export const PUBLISHER_CLOCK = "2026-12-22T12:00:00.000Z";

const AGENDA = '<ul class="wp-block-list schedule-ul">'
  + "<li><strong>6:45 PM &#8211; Public Hearing on Budgets for Fiscal Year 2028</strong></li></ul><p></p>";

const TEXT = {
  "needs-statement": [
    "7. SUMMARY OF PRIORITIZED BUDGET REQUESTS",
    "CAPITAL BUDGET REQUESTS",
    "Brooklyn Public Library (BPL)",
    "   2 of 2     Create a new library     BPL",
    "Create a new, or renovate or upgrade an existing public library",
    "The Cortelyou branch is the busiest small branch in the borough and the board asks that it be expanded.",
  ].join("\n"),
  "preliminary-register": "Register of Community Board Budget Requests for the Preliminary Budget of the City of New York",
  "adopted-register": "Register of Community Board Budget Requests for the Adopted Budget of the City of New York",
  "comment-letter": "\f\f\f",
  "ratified-minutes": "On a motion made and seconded, it was: RESOLVED (25-0-1) to send a Letter of Comment to the city.",
};

const word = (x, y, text) => `<word xMin="${x}" yMin="${y}" xMax="${x + 5}" yMax="${y + 8}">${text}</word>`;
const registerBoxes = (header) => `<page width="612" height="792">${[
  word(300, 10, header), word(330, 10, "Budget"), word(360, 10, "Response"),
  word(20, 40, "214202702C"), word(60, 40, "Request:"), word(300, 40, "Contact"), word(330, 40, "your"), word(360, 40, "officials."),
].join("")}</page>`;

const documentBytes = (id) => Buffer.from(`%PDF-1.4 ${id}`);
const documentId = (bytes) => Buffer.from(bytes).toString("utf8").replace("%PDF-1.4 ", "");

/**
 * `replace` swaps the body served for one document id; `text` swaps the text
 * layer one document yields.
 */
export function hearingContextPublisher({ replace = {}, text = {} } = {}) {
  const plan = HEARING_CONTEXT_PLAN.find((entry) => entry.previous_cycle);
  const documents = plan.previous_cycle.documents;
  const requests = [];
  const respond = (body, type) => new Response(body, { status: 200, headers: { "content-type": type } });
  const fetchImpl = async (url) => {
    requests.push(String(url));
    if (HEARING_CONTEXT_PLAN.some((entry) => entry.hearing.source_url === url)) return respond(AGENDA, "text/html");
    const index = Object.entries(plan.previous_cycle.index_urls).find(([, address]) => address === url);
    if (index) {
      return respond(documents.filter((entry) => entry.index === index[0])
        .map((entry) => `<a href="/files/${entry.pattern}">${entry.id}</a>`).join(""), "text/html");
    }
    const planned = documents.find((entry) => url.endsWith(entry.pattern));
    if (!planned) return new Response("missing", { status: 404 });
    return replace[planned.id] ?? respond(documentBytes(planned.id), "application/pdf");
  };
  return {
    requests,
    fetchImpl,
    extractText: (bytes) => text[documentId(bytes)] ?? TEXT[documentId(bytes)],
    extractWordBoxes: (bytes) => registerBoxes(documentId(bytes) === "adopted-register" ? "Adopted" : "Preliminary"),
    now: () => new Date(PUBLISHER_CLOCK),
  };
}
