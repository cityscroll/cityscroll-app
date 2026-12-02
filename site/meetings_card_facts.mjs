/**
 * Small, pure meetings-card display helpers (affected area and venue text),
 * split out of site/app/feed-actions.mjs to keep that module under its
 * measured working-bar byte ceiling (test/site_module_architecture.mjs).
 * No behavior change from their prior in-file versions.
 */

import { communityBoardPageHref } from "./community_board_links.mjs";
import { communityBoardShortLabel } from "./community_board_search.mjs";

// A board id such as "manhattan-cb-11" reads as "Manhattan CB11"; any other place keeps its own words.
const areaLabel=value=>communityBoardShortLabel(value)||value;

// Words as a reader sees them: case, punctuation and spacing are not distinctions.
function words(value){
  return String(value??"").toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu," ").trim();
}
export function sameWords(left,right){
  const a=words(left);
  return a!==""&&a===words(right);
}

// A place label restates the venue when it is the venue's name or begins with
// the venue's street line ("253 Broadway" and "253 Broadway, 2nd Floor, ...").
function restatesVenue(label,venue){
  const text=words(label);
  if(!text) return false;
  const street=words(String(venue.address||"").split(",")[0]);
  return text===words(venue.building)||(street.length>=5&&(text===street||text.startsWith(street+" ")));
}

// The place facts of one record, each stated once. An address the venue line
// already names is the venue, not a second place the notice affects.
function areaValues(record){
  const area=record.affected_area||{};
  const venue=record.venue||{};
  const values=[
    ...(area.neighborhoods||[]),
    ...(area.boroughs||[]),
    ...(area.community_districts||[]).map(cd=>t("community_district_short",{n:cd})),
    ...(area.community_boards||[]),
    ...(area.addresses||[]).map(address=>address.label),
    ...(area.street_ranges||[]).map(range=>range.label),
    ...(area.tax_lots||[]).map(lot=>lot.label),
    ...(area.project_names||[]),
  ].filter(Boolean).filter(value=>!restatesVenue(value,venue));
  return [...new Set(values)];
}

export function hearingAreaText(record){
  const area=record.affected_area||{};
  if(area.scope==="citywide") return t("citywide");
  if(area.scope==="unlocated") return "";
  return areaValues(record).map(areaLabel).join(" · ");
}

export function hearingAreaHTML(record){
  const area=record.affected_area||{};
  if(area.scope==="citywide") return escUiHtml(t("citywide"));
  if(area.scope==="unlocated") return "";
  return areaValues(record).map(value=>{
    const href=communityBoardPageHref(value);
    return href
      ? `<a class="community-board-reference" href="${escUiHtml(href)}">${escUiHtml(areaLabel(value))}</a>`
      : escUiHtml(value);
  }).join(" · ");
}

/**
 * What a card leaves out because it already says it once: the agency tag when
 * it only repeats the heading, and the venue line when the attend guide below
 * already carries the same address.
 */
export function meetingCardRepeats(record,{title,agency,guideHTML=""}){
  const venue=record.venue||{};
  const guideText=String(guideHTML).replace(/<[^>]*>/g," ").replace(/&amp;/g,"&").replace(/&#39;/g,"'").replace(/&quot;/g,'"');
  const stated=[venue.building,venue.address].filter(Boolean);
  return {
    agencyRepeatsTitle:sameWords(agency,title),
    // A board or Council record without a description of its own carries its keyword blob
    // (heading, venue and body names, repeated) as one; that is search text, not a summary.
    descriptionIsSearchText:sameWords(record.description,record.search_text),
    guideStatesVenue:stated.length>0&&stated.every(part=>words(guideText).includes(words(part))),
  };
}

export function hearingVenueText(record){
  const venue=record.venue||{}, labels={
    "virtual":"venue_virtual","in-person":"venue_in_person","hybrid":"venue_hybrid"
  };
  return [labels[venue.mode]?t(labels[venue.mode]):"", venue.building, venue.address].filter(Boolean).join(" · ");
}

globalThis.hearingAreaText = hearingAreaText;
globalThis.hearingVenueText = hearingVenueText;
