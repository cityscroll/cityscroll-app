/**
 * Compatibility adapter for the issue-scoped board document classifier.
 *
 * The classifier itself lives in `capabilities/issue_portability.mjs` and
 * takes the issue, board, and alias sets as explicit inputs. This path keeps
 * its original exports for existing readers and holds only the reviewed
 * Emmons/CB15 configuration; an absent issue or board never falls back to it.
 */

export {
  BOARD_DOCUMENT_ACTION_TYPES,
  BOARD_DOCUMENT_ISSUE_SLICE_SCHEMA,
  BOARD_DOCUMENT_SOURCE_KINDS,
  classifyBoardDocumentIssueDocuments,
  normalizeBoardDocumentIssueConfig,
  renderBoardDocumentIssueSlice,
} from "../capabilities/issue_portability.mjs";
import { normalizeBoardDocumentIssueConfig } from "../capabilities/issue_portability.mjs";

/** Reviewed alias sets for the 3218 Emmons issue; the monitor pack shares them. */
export const EMMONS_ALIAS_SETS = Object.freeze([
  Object.freeze({ id: "address", terms: Object.freeze(["3218 Emmons", "3218 Emmons Avenue"]) }),
  Object.freeze({ id: "hotel", terms: Object.freeze(["Gold Star Inn", "Comfort Inn Sheepshead Bay"]) }),
  Object.freeze({ id: "shelter", terms: Object.freeze(["Sheepshead Bay shelter"]) }),
]);

export const EMMONS_BOARD_DOCUMENT_ISSUE_CONFIG = normalizeBoardDocumentIssueConfig({
  issue_id: "emmons-shelter",
  board_id: "brooklyn-cb-15",
  board_label: "CB15",
  aliases: EMMONS_ALIAS_SETS,
});
