/**
 * Compatibility adapter. The identifier helpers live in
 * `capabilities/printed_identifiers.mjs` and site history lives in
 * `capabilities/facility_history.mjs`, the one owner of parcel and facility
 * history; this path re-exports them unchanged so existing search producers
 * keep their import. Add no logic here.
 */
export {
  exactIdentifierVariants,
  normalizeSearchIdentifier,
} from "../capabilities/printed_identifiers.mjs";
export { siteHistoryForParcelIds } from "../capabilities/facility_history.mjs";
