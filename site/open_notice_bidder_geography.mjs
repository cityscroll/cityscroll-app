/**
 * Provenance-tagged bidder service geography for open City Record solicitations.
 *
 * Separate from the strict exact-BBL work-site projection: a bidder needs a borough-level
 * service area even when a notice names a contract umbrella, a borough, an agency facility,
 * or a named NYC facility rather than a single tax lot. Rules are deterministic and applied
 * in precedence order: exact_site -> named_borough -> agency_or_code -> facility_gazetteer
 * -> citywide_scope -> unspecified. Every result names the evidence that produced it.
 * Nothing is inferred from an unlisted vendor field or a bare agency name.
 */

import { plainText } from "./location_extract.mjs";

export const OPEN_NOTICE_BIDDER_GEOGRAPHY_SCHEMA = "cityscroll.open_notice_bidder_geography.v1";
export const OPEN_NOTICE_BIDDER_GEOGRAPHY_COVERAGE_SCHEMA =
  "cityscroll.open_notice_bidder_geography_coverage.v1";
export const OPEN_NOTICE_BIDDER_GEOGRAPHY_RULE_VERSION = "bidder-geography-v1";

export const BIDDER_GEOGRAPHY_BASES = Object.freeze([
  "exact_site",
  "named_borough",
  "agency_or_code",
  "facility_gazetteer",
  "citywide_scope",
  "packet_pdf_site",
  "unspecified",
]);

export const BIDDER_GEOGRAPHY_BOROUGHS = Object.freeze([
  "Manhattan",
  "Bronx",
  "Brooklyn",
  "Queens",
  "Staten Island",
]);

export const OPEN_NOTICE_BIDDER_GEOGRAPHY_RULE = [
  "Bidder service geography is derived in precedence order: exact_site from resolved work_sites;",
  "named_borough from the notice title and boilerplate-stripped description after removing agency HQ",
  "and bid-drop addresses; agency_or_code from single-borough agencies, DDC borough prefixes and",
  "Parks borough prefixes; facility_gazetteer from a curated NYC facility map; citywide_scope from",
  "explicit citywide, five boroughs, all boroughs, various locations, When & Where phrasing",
  "without a borough list, and citywide prequalified-list codes (PQL); otherwise unspecified. Nothing is guessed from a bare agency name, a",
  "vendor field, or an address where bids are delivered or opened.",
].join(" ");

const STOPLIST_ADDRESSES = Object.freeze([
  /(?:1|one)\s+centre\s+st(?:reet)?/i,
  /30-30\s+thomson\s+ave(?:nue)?/i,
  /59-17\s+junction\s+(?:blvd|boulevard)/i,
  /255\s+greenwich\s+st(?:reet)?/i,
  /125\s+worth\s+st(?:reet)?/i,
  /50\s+water\s+st(?:reet)?/i,
  /42-09\s+28th\s+st(?:reet)?/i,
  /96-05\s+horace\s+harding(?:\s+(?:blvd|boulevard|expy|expressway))?/i,
]);

const STOPLIST_ADDRESS_RE = new RegExp(
  `(?:${STOPLIST_ADDRESSES.map((pattern) => pattern.source).join("|")})`
  + String.raw`(?:\s*,?\s*\b(?:New\s+York|Manhattan|Bronx|Brooklyn|Queens|Staten\s+Island|Long\s+Island\s+City|L\.?I\.?C\.?|Flushing|Elmhurst|Corona)\b)?`
  + String.raw`(?:\s*,?\s*\b(?:NY|N\.Y\.)\b(?:\s*,?\s*\b\d{5}(?:-\d{4})?\b)?)?`
  + String.raw`(?:\s*,?\s*\b\d{5}(?:-\d{4})?\b)?`,
  "gi",
);

const BOROUGH_ALIASES = Object.freeze({
  manhattan: "Manhattan",
  "new york county": "Manhattan",
  bronx: "Bronx",
  "bronx county": "Bronx",
  brooklyn: "Brooklyn",
  "kings county": "Brooklyn",
  queens: "Queens",
  "queens county": "Queens",
  "staten island": "Staten Island",
  "richmond county": "Staten Island",
});

const BOROUGH_NAME_RE = /\b(New York County|Bronx County|Kings County|Queens County|Richmond County|Staten Island|Manhattan|Bronx|Brooklyn|Queens)\b/gi;
const BIDDER_COMMUNITY_DISTRICT_RE = /\b(MN|BX|BK|QN|SI)\s?0?([1-9]|1[0-8])\b/g;
const COMMUNITY_DISTRICT_BOROUGH = Object.freeze({
  MN: "Manhattan",
  BX: "Bronx",
  BK: "Brooklyn",
  QN: "Queens",
  SI: "Staten Island",
});
const BOROUGH_CODE = Object.freeze({
  M: "Manhattan",
  X: "Bronx",
  K: "Brooklyn",
  Q: "Queens",
  R: "Staten Island",
});
const PARKS_BOROUGH_CODE = Object.freeze({
  M: "Manhattan",
  X: "Bronx",
  B: "Brooklyn",
  Q: "Queens",
  R: "Staten Island",
});

const DESCRIPTION_FIELDS = Object.freeze([
  "additional_description_1",
  "additional_description_2",
  "additional_description_3",
]);

const SINGLE_BOROUGH_AGENCIES = Object.freeze([
  { pattern: /\bBrooklyn\s+Bridge\s+Park\b/i, borough: "Brooklyn", label: "Brooklyn Bridge Park" },
  {
    pattern: /\bBrooklyn\s+Navy\s+Yard\s+Development\s+Corp\.?(?:\s+Inc\.?)?/i,
    borough: "Brooklyn",
    label: "Brooklyn Navy Yard Development Corp.",
  },
  {
    pattern: /\bDistrict\s+Attorney\s*[-–—]\s*New\s+York\s+County\b/i,
    borough: "Manhattan",
    label: "District Attorney - New York County",
  },
  {
    pattern: /\bDistrict\s+Attorney\s*[-–—]\s*Bronx\s+County\b/i,
    borough: "Bronx",
    label: "District Attorney - Bronx County",
  },
  {
    pattern: /\bDistrict\s+Attorney\s*[-–—]\s+Kings\s+County\b/i,
    borough: "Brooklyn",
    label: "District Attorney - Kings County",
  },
  {
    pattern: /\bDistrict\s+Attorney\s*[-–—]\s+Queens\s+County\b/i,
    borough: "Queens",
    label: "District Attorney - Queens County",
  },
  {
    pattern: /\bDistrict\s+Attorney\s*[-–—]\s+Richmond\s+County\b/i,
    borough: "Staten Island",
    label: "District Attorney - Richmond County",
  },
  {
    pattern: /\bTrust\s+for\s+Governors\s+Island\b/i,
    borough: "Manhattan",
    label: "Trust for Governors Island",
  },
]);

const DDC_PREFIX_RE = /\b(?:HW|SE)([XKMQR])(?=[0-9-]|\b)/gi;
const PARKS_TOKEN_RE = /\b([BMQXR])\d{1,4}(?:-[A-Z0-9]+)+\b/g;
const PARKS_PIN_RE = /^\s*([BMQXR])\d{1,4}(?:-[A-Z0-9]+)*\s*$/i;
const DDC_AGENCY_RE = /\bDesign\s+and\s+Construction\b/i;
const PARKS_AGENCY_RE = /\bParks\s+and\s+Recreation\b/i;

const FACILITY_GAZETTEER = Object.freeze([
  { pattern: /\bNorth\s+Central\s+Bronx\b|\bNCB\b|\bNorth\s+Central\s+Bronx\s+Hospital\b/i, boroughs: ["Bronx"], label: "North Central Bronx Hospital" },
  { pattern: /\bSouth\s+Brooklyn\s+Health\b|\bSBH\b/i, boroughs: ["Brooklyn"], label: "South Brooklyn Health" },
  { pattern: /\bLincoln\s+Hospital\b/i, boroughs: ["Bronx"], label: "Lincoln Hospital" },
  { pattern: /\bElmhurst\s+Hospital\b/i, boroughs: ["Queens"], label: "Elmhurst Hospital" },
  { pattern: /\bMetropolitan\s+Hospital\b|\bMetropolitan\s*[-–—]\s*Nuclear\b/i, boroughs: ["Manhattan"], label: "Metropolitan Hospital" },
  { pattern: /\bHarlem\s+Hospital\b|\bMLK\s+Pavilion\b/i, boroughs: ["Manhattan"], label: "Harlem Hospital" },
  { pattern: /\bJacobi(?:\s+Medical\s+Center)?\b/i, boroughs: ["Bronx"], label: "Jacobi Medical Center" },
  { pattern: /\bBellevue\s+Hospital\b/i, boroughs: ["Manhattan"], label: "Bellevue Hospital" },
  { pattern: /\bKings\s+County\s+Hospital\b/i, boroughs: ["Brooklyn"], label: "Kings County Hospital" },
  { pattern: /\bWoodhull(?:\s+Hospital)?\b/i, boroughs: ["Brooklyn"], label: "Woodhull Hospital" },
  { pattern: /\bConey\s+Island\s+Hospital\b/i, boroughs: ["Brooklyn"], label: "Coney Island Hospital" },
  { pattern: /\bQueens\s+Hospital\s+Center\b|\bNYC\s+H\+H\/Queens\b/i, boroughs: ["Queens"], label: "NYC H+H/Queens" },
  { pattern: /\bGotham(?:\s*\/\s*East\s+New\s+York)?\b|\bEast\s+New\s+York\s*\(ENY\)/i, boroughs: ["Brooklyn"], label: "Gotham Health East New York" },
  { pattern: /\bStaten\s+Island\s+University\s+Hospital\b/i, boroughs: ["Staten Island"], label: "Staten Island University Hospital" },
  { pattern: /\bRichmond\s+University\s+Medical\s+Center\b/i, boroughs: ["Staten Island"], label: "Richmond University Medical Center" },
  { pattern: /\bSeaview\b/i, boroughs: ["Staten Island"], label: "Seaview Hospital" },
  { pattern: /\bGouverneur\b/i, boroughs: ["Manhattan"], label: "Gouverneur Hospital" },
  { pattern: /\bColer\b/i, boroughs: ["Manhattan"], label: "Coler Hospital" },
  { pattern: /\b(H|NYC)\s*H\+H\s*[-–—]\s*Queens\b/i, boroughs: ["Queens"], label: "NYC H+H/Queens" },

  { pattern: /\bGowanus\b/i, boroughs: ["Brooklyn"], label: "Gowanus" },
  { pattern: /\bOakwood\s+Beach\b/i, boroughs: ["Staten Island"], label: "Oakwood Beach WRRF" },
  { pattern: /\bNorth\s+River\b/i, boroughs: ["Manhattan"], label: "North River WRRF" },
  { pattern: /\bPaerdegat\b/i, boroughs: ["Brooklyn"], label: "Paerdegat Pumping Station" },
  { pattern: /\bBergen\s+Basin\b/i, boroughs: ["Queens"], label: "Bergen Basin" },
  { pattern: /\b150th\s+Street\s+Trunk\s+Sewer\b/i, boroughs: ["Queens"], label: "150th Street Trunk Sewer" },
  { pattern: /\bGuy\s+R\.?\s+Brewer\b/i, boroughs: ["Queens"], label: "Guy R. Brewer Boulevard" },
  { pattern: /\bFlushing\s+Creek\b/i, boroughs: ["Queens"], label: "Flushing Creek" },
  { pattern: /\bNewtown\s+Creek\b/i, boroughs: ["Brooklyn", "Queens"], label: "Newtown Creek" },
  { pattern: /\bRed\s+Hook\s+WRRF\b/i, boroughs: ["Brooklyn"], label: "Red Hook WRRF" },
  { pattern: /\bBowery\s+Bay\b/i, boroughs: ["Queens"], label: "Bowery Bay WRRF" },
  { pattern: /\bTallman\s+Island\b/i, boroughs: ["Queens"], label: "Tallman Island WRRF" },
  { pattern: /\bJamaica\s+WRRF\b/i, boroughs: ["Queens"], label: "Jamaica WRRF" },
  { pattern: /\bHunts\s+Point\s+WRRF\b/i, boroughs: ["Bronx"], label: "Hunts Point WRRF" },
  { pattern: /\bPort\s+Richmond\s+WRRF\b/i, boroughs: ["Staten Island"], label: "Port Richmond WRRF" },
  { pattern: /\bWards\s+Island\s+WRRF\b/i, boroughs: ["Manhattan"], label: "Wards Island WRRF" },

  { pattern: /\bConey\s+Island\b/i, boroughs: ["Brooklyn"], label: "Coney Island" },
  { pattern: /\bRandall'?s\s+Island\b/i, boroughs: ["Manhattan"], label: "Randall's Island Park" },
  { pattern: /\bOcean\s+Breeze\s+Park\b/i, boroughs: ["Staten Island"], label: "Ocean Breeze Park" },
  { pattern: /\bBroadway\s+Malls\b|\bW\s?96\s+Street\s+Building\b/i, boroughs: ["Manhattan"], label: "Broadway Malls" },
  { pattern: /\bJesse\s+Owens\s+Playground\b/i, boroughs: ["Brooklyn"], label: "Jesse Owens Playground" },
  { pattern: /\bCentral\s+Park\b/i, boroughs: ["Manhattan"], label: "Central Park" },
  { pattern: /\bProspect\s+Park\b/i, boroughs: ["Brooklyn"], label: "Prospect Park" },
  { pattern: /\bFlushing\s+Meadows(?:-Corona\s+Park)?\b/i, boroughs: ["Queens"], label: "Flushing Meadows-Corona Park" },
  { pattern: /\bPelham\s+Bay\s+Park\b/i, boroughs: ["Bronx"], label: "Pelham Bay Park" },
  { pattern: /\bVan\s+Cortlandt\s+Park\b/i, boroughs: ["Bronx"], label: "Van Cortlandt Park" },
  { pattern: /\bFort\s+Greene\s+Park\b/i, boroughs: ["Brooklyn"], label: "Fort Greene Park" },
  { pattern: /\bMcCarren\s+Park\b/i, boroughs: ["Brooklyn"], label: "McCarren Park" },
  { pattern: /\bFresh\s+Kills\s+Park\b/i, boroughs: ["Staten Island"], label: "Fresh Kills Park" },
  { pattern: /\bRockaway\s+Beach\b/i, boroughs: ["Queens"], label: "Rockaway Beach" },
  { pattern: /\bOrchard\s+Beach\b/i, boroughs: ["Bronx"], label: "Orchard Beach" },
  { pattern: /\bClove\s+Lakes\s+Park\b/i, boroughs: ["Staten Island"], label: "Clove Lakes Park" },
  { pattern: /\bSnug\s+Harbor\b/i, boroughs: ["Staten Island"], label: "Snug Harbor" },

  { pattern: /\bBorough\s+of\s+Manhattan\s+Community\s+College\b|\bBMCC\b/i, boroughs: ["Manhattan"], label: "BMCC" },
  { pattern: /\bBronx\s+Community\s+College\b/i, boroughs: ["Bronx"], label: "Bronx Community College" },
  { pattern: /\bHostos(?:\s+Community\s+College)?\b/i, boroughs: ["Bronx"], label: "Hostos Community College" },
  { pattern: /\bLehman\s+College\b/i, boroughs: ["Bronx"], label: "Lehman College" },
  { pattern: /\bKingsborough(?:\s+Community\s+College)?\b/i, boroughs: ["Brooklyn"], label: "Kingsborough Community College" },
  { pattern: /\bBrooklyn\s+College\b/i, boroughs: ["Brooklyn"], label: "Brooklyn College" },
  { pattern: /\bMedgar\s+Evers\b/i, boroughs: ["Brooklyn"], label: "Medgar Evers College" },
  { pattern: /\bNew\s+York\s+City\s+College\s+of\s+Technology\b|\bCity\s+Tech\b/i, boroughs: ["Brooklyn"], label: "New York City College of Technology" },
  { pattern: /\bQueens\s+College\b/i, boroughs: ["Queens"], label: "Queens College" },
  { pattern: /\bQueensborough\s+Community\s+College\b/i, boroughs: ["Queens"], label: "Queensborough Community College" },
  { pattern: /\bYork\s+College\b/i, boroughs: ["Queens"], label: "York College" },
  { pattern: /\bLaGuardia\s+Community\s+College\b/i, boroughs: ["Queens"], label: "LaGuardia Community College" },
  { pattern: /\bHunter\s+College\b/i, boroughs: ["Manhattan"], label: "Hunter College" },
  { pattern: /\bCity\s+College\s+of\s+New\s+York\b|\bCCNY\b/i, boroughs: ["Manhattan"], label: "City College of New York" },
  { pattern: /\bBaruch\s+College\b/i, boroughs: ["Manhattan"], label: "Baruch College" },
  { pattern: /\bJohn\s+Jay\s+College\b/i, boroughs: ["Manhattan"], label: "John Jay College" },
  { pattern: /\bGraduate\s+Center\b|\bCUNY\s+Central\b/i, boroughs: ["Manhattan"], label: "CUNY Graduate Center" },
  { pattern: /\bCollege\s+of\s+Staten\s+Island\b/i, boroughs: ["Staten Island"], label: "College of Staten Island" },

  { pattern: /\bQueensboro\s+Bridge\b|\b59th\s+Street\s+Bridge\b/i, boroughs: ["Queens", "Manhattan"], label: "Queensboro Bridge" },
  { pattern: /\bBrooklyn\s+Bridge\b/i, boroughs: ["Brooklyn", "Manhattan"], label: "Brooklyn Bridge" },
  { pattern: /\bManhattan\s+Bridge\b/i, boroughs: ["Manhattan", "Brooklyn"], label: "Manhattan Bridge" },
  { pattern: /\bWilliamsburg\s+Bridge\b/i, boroughs: ["Brooklyn", "Manhattan"], label: "Williamsburg Bridge" },
  { pattern: /\bVerrazzano(?:-Narrows)?\s+Bridge\b/i, boroughs: ["Brooklyn", "Staten Island"], label: "Verrazzano-Narrows Bridge" },
  { pattern: /\bHugh\s+L\.?\s+Carey\s+Tunnel\b|\bBrooklyn[-– ]Battery\s+Tunnel\b/i, boroughs: ["Brooklyn", "Manhattan"], label: "Hugh L. Carey Tunnel" },
  { pattern: /\bHolland\s+Tunnel\b/i, boroughs: ["Manhattan"], label: "Holland Tunnel" },
  { pattern: /\bLincoln\s+Tunnel\b/i, boroughs: ["Manhattan"], label: "Lincoln Tunnel" },
  { pattern: /\bGeorge\s+Washington\s+Bridge\b/i, boroughs: ["Manhattan"], label: "George Washington Bridge" },
  { pattern: /\bRFK\s+Bridge\b|\bTriborough\s+Bridge\b/i, boroughs: ["Manhattan", "Queens", "Bronx"], label: "RFK Bridge" },
  { pattern: /\bThrogs\s+Neck\s+Bridge\b/i, boroughs: ["Queens", "Bronx"], label: "Throgs Neck Bridge" },
  { pattern: /\bBronx[-– ]Whitestone\s+Bridge\b|\bWhitestone\s+Bridge\b/i, boroughs: ["Queens", "Bronx"], label: "Bronx-Whitestone Bridge" },
  { pattern: /\bQueens[-– ]Midtown\s+Tunnel\b/i, boroughs: ["Queens", "Manhattan"], label: "Queens-Midtown Tunnel" },
  { pattern: /\bGoethals\s+Bridge\b/i, boroughs: ["Staten Island"], label: "Goethals Bridge" },
  { pattern: /\bBayonne\s+Bridge\b/i, boroughs: ["Staten Island"], label: "Bayonne Bridge" },
  { pattern: /\bOuterbridge\s+Crossing\b/i, boroughs: ["Staten Island"], label: "Outerbridge Crossing" },

  { pattern: /\bEast\s+Side\s+Coast\s+Resiliency\b|\bESCR\b/i, boroughs: ["Manhattan"], label: "East Side Coastal Resiliency" },
  { pattern: /\bEast\s+New\s+York\s+Industrial\s+Business\s+Zone\b|\bEast\s+New\s+York\b/i, boroughs: ["Brooklyn"], label: "East New York" },
  { pattern: /\bHaber\s+Houses\b/i, boroughs: ["Brooklyn"], label: "Haber Houses" },
  { pattern: /\bMarlboro\s+Houses\b/i, boroughs: ["Brooklyn"], label: "Marlboro Houses" },
  { pattern: /\bO'?Dwyer\s+Gardens\b/i, boroughs: ["Brooklyn"], label: "O'Dwyer Gardens" },
  { pattern: /\b91st\s+Street\s+Marine\s+Transfer\b/i, boroughs: ["Manhattan"], label: "E. 91st Street Marine Transfer Station" },
  { pattern: /\bZerega\b/i, boroughs: ["Bronx"], label: "Zerega Avenue" },
  { pattern: /\bJoralemon\b/i, boroughs: ["Brooklyn"], label: "Joralemon Street" },

  { pattern: /\bHarlem\b/i, boroughs: ["Manhattan"], label: "Harlem" },
  { pattern: /\bWashington\s+Heights\b/i, boroughs: ["Manhattan"], label: "Washington Heights" },
  { pattern: /\bInwood\b/i, boroughs: ["Manhattan"], label: "Inwood" },
  { pattern: /\bLower\s+East\s+Side\b/i, boroughs: ["Manhattan"], label: "Lower East Side" },
  { pattern: /\bSouth\s+Bronx\b/i, boroughs: ["Bronx"], label: "South Bronx" },
  { pattern: /\bMott\s+Haven\b/i, boroughs: ["Bronx"], label: "Mott Haven" },
  { pattern: /\bHunts\s+Point\b/i, boroughs: ["Bronx"], label: "Hunts Point" },
  { pattern: /\bFordham\b/i, boroughs: ["Bronx"], label: "Fordham" },
  { pattern: /\bBed-?Stuy(?:vesant)?\b|\bBedford-Stuyvesant\b/i, boroughs: ["Brooklyn"], label: "Bed-Stuy" },
  { pattern: /\bBrownsville\b/i, boroughs: ["Brooklyn"], label: "Brownsville" },
  { pattern: /\bCrown\s+Heights\b/i, boroughs: ["Brooklyn"], label: "Crown Heights" },
  { pattern: /\bWilliamsburg\b/i, boroughs: ["Brooklyn"], label: "Williamsburg" },
  { pattern: /\bBushwick\b/i, boroughs: ["Brooklyn"], label: "Bushwick" },
  { pattern: /\bAstoria\b/i, boroughs: ["Queens"], label: "Astoria" },
  { pattern: /\bLong\s+Island\s+City\b|\bL\.?I\.?C\.?\b/i, boroughs: ["Queens"], label: "Long Island City" },
  { pattern: /\bFlushing\b/i, boroughs: ["Queens"], label: "Flushing" },
  { pattern: /\bJamaica\b/i, boroughs: ["Queens"], label: "Jamaica" },
  { pattern: /\bRockaway\b/i, boroughs: ["Queens"], label: "Rockaway" },
  { pattern: /\bSouth\s+Hollis\b/i, boroughs: ["Queens"], label: "South Hollis" },
  { pattern: /\bSunnyside\b/i, boroughs: ["Queens"], label: "Sunnyside" },
  { pattern: /\bSt\.?\s*George\b/i, boroughs: ["Staten Island"], label: "St. George" },
  { pattern: /\bTottenville\b/i, boroughs: ["Staten Island"], label: "Tottenville" },
]);

const CITYWIDE_SCOPE_RE = new RegExp([
  String.raw`\bcitywide\b(?!\s+(?:administrat\w+|procurement|personnel))`,
  String.raw`\bcity[\s-]?wide\b(?!\s+(?:administrat\w+|procurement|personnel))`,
  String.raw`\ball\s+(?:the\s+)?five\s+boroughs\b`,
  String.raw`\bfive\s+boroughs\b`,
  String.raw`\ball\s+boroughs\b`,
  String.raw`\bthroughout\s+(?:the\s+)?(?:new\s+york\s+)?city\b`,
  String.raw`\bvarious\s+(?:(?:nyc|city)\s+)?(?:locations?|sites?|addresses|properties|buildings|schools?|developments?|facilities|parks?)\b`,
  String.raw`\bmultiple\s+(?:locations?|sites?)\b`,
  String.raw`\bwhen\s*(?:&|and)\s*where\b`,
].join("|"), "i");
const PREQUALIFIED_LIST_RE = /\bPQL[ -]?\d{0,6}\b|\bpre-?qualified\s+list\b/i;

function canonicalBoroughList(values) {
  const set = new Set((values || []).filter(Boolean));
  return BIDDER_GEOGRAPHY_BOROUGHS.filter((borough) => set.has(borough));
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_RE = /(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g;
const ADDRESS_MENTION_RE = /\b\d{1,5}(?:-\d{1,5})?\s+[A-Z0-9][A-Za-z0-9.'’/&-]*(?:\s+[A-Za-z0-9.'’/&-]+){0,6}?\s+(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Place|Pl|Lane|Ln|Drive|Dr|Parkway|Pkwy|Broadway|Court|Ct|Terrace|Plaza)\b\.?(?:(?:\s*,)?\s*[A-Z][A-Za-z.'’&-]*(?:\s+[A-Z][A-Za-z.'’&-]*){0,2})?(?:(?:\s*,)?\s*(?:NY|N\.Y\.))?(?:(?:\s*,)?\s*\d{5}(?:-\d{4})?)?/g;
const BOILERPLATE_CUE_RE = /\b(?:pre-?bid|pre-?proposal|pre-?submission|pre-?application|conference|meetings?|site\s+(?:visits?|tours?|inspections?)|walk[\s-]?through|walk\s+to\s+the\s+site|bid\s+opening|bids?\s+(?:are|is|will\s+be|must\s+be|shall\s+be|may\s+be)\s+(?:due|received|submitted|delivered|opened|sent)|(?:submit|send|deliver|mail)\s+(?:your\s+|the\s+)?(?:bid|proposal|response|application|hard\s+cop)|drop[\s-]?off|hand[\s-]?deliver\w*|sealed\s+(?:bids?|proposals?)|pick[\s-]?up|obtain(?:ed)?|download|contracts?\s+office|office\s+of|division\s+of|bureau\s+of|headquarters|agency\s+office|vendor\s+address|vendor(?:'s|’s|s')?\s+(?:business\s+)?(?:address|office|place\s+of\s+business)|bidder(?:'s|’s|s')?\s+(?:business\s+)?(?:address|office|place\s+of\s+business)|attn|attention|inquiries|contact|RSVP)\b/i;
const TITLE_BOILERPLATE_CUE_RE = /\b(?:bid\s+opening|drop[\s-]?off|hand[\s-]?deliver|submit\s+to|deliver\s+to|pick[\s-]?up|contracts\s+office|agency\s+office)\b/i;

function scrubContacts(text) {
  return String(text ?? "").replace(EMAIL_RE, "[email removed]").replace(PHONE_RE, "[phone removed]");
}

function cleanEvidence(text, max = 180) {
  const stripped = scrubContacts(text).replace(/\s+/g, " ").trim();
  return stripped.length <= max ? stripped : `${stripped.slice(0, max - 1).trimEnd()}…`;
}

function stripStopAddresses(text) {
  return String(text ?? "").replace(STOPLIST_ADDRESS_RE, " ").replace(/\s+/g, " ").trim();
}

function blocksOf(raw) {
  const html = String(raw ?? "");
  if (!html.trim()) return [];
  return html
    .split(/<\/?(?:p|li|ul|ol|div|h[1-6]|tr|br)\b[^>]*>/i)
    .map((block) => plainText(block))
    .filter(Boolean);
}

function cleanNoticeField(raw, { isTitle = false } = {}) {
  if (!raw) return "";
  const kept = [];
  for (const block of isTitle ? [plainText(raw)] : blocksOf(raw)) {
    const sentences = isTitle ? [block] : block.split(/(?<=[.!?])\s+(?=[A-Z0-9(])/);
    for (const sentence of sentences) {
      let text = stripStopAddresses(sentence);
      if (!text) continue;
      if (isTitle ? TITLE_BOILERPLATE_CUE_RE.test(text) : BOILERPLATE_CUE_RE.test(text)) {
        if (!isTitle) continue;
        text = text.replace(ADDRESS_MENTION_RE, " ");
      }
      text = stripStopAddresses(text);
      if (text) kept.push(text);
    }
  }
  return kept.join(" ").replace(/\s+/g, " ").trim();
}

function boroughMatches(text) {
  const matches = [];
  if (!text) return matches;
  for (const match of text.matchAll(BOROUGH_NAME_RE)) {
    const borough = BOROUGH_ALIASES[match[1].toLowerCase()];
    if (borough) matches.push({ borough, token: match[1] });
  }
  for (const match of text.matchAll(BIDDER_COMMUNITY_DISTRICT_RE)) {
    const borough = COMMUNITY_DISTRICT_BOROUGH[match[1].toUpperCase()];
    if (borough) matches.push({ borough, token: match[0] });
  }
  return matches;
}

function evidenceForFieldMatches(fieldLabel, matches) {
  const tokens = [...new Set(matches.map((match) => match.token))];
  return `${fieldLabel} names ${tokens.join(", ")}`;
}

function exactSiteResult(workSites) {
  if (!Array.isArray(workSites) || !workSites.length) return null;
  const boroughs = canonicalBoroughList(workSites.map((site) => {
    const raw = String(site?.borough || "").trim();
    return BOROUGH_ALIASES[raw.toLowerCase()] || (BIDDER_GEOGRAPHY_BOROUGHS.includes(raw) ? raw : null);
  }));
  if (!boroughs.length) return null;
  const addresses = workSites
    .map((site) => String(site?.address || "").trim())
    .filter(Boolean);
  const evidence = addresses.length
    ? `Resolved work ${addresses.length === 1 ? "site" : "sites"}: ${addresses.join("; ")}`
    : "Resolved work site";
  return {
    service_boroughs: boroughs,
    is_citywide: false,
    basis: "exact_site",
    evidence: cleanEvidence(evidence),
  };
}

function agencyOrCodeResult(notice, agencyName) {
  for (const entry of SINGLE_BOROUGH_AGENCIES) {
    if (entry.pattern.test(agencyName)) {
      return {
        service_boroughs: [entry.borough],
        is_citywide: false,
        basis: "agency_or_code",
        evidence: cleanEvidence(`Agency: ${entry.label}`),
      };
    }
  }
  const fields = [
    ["title", String(notice?.short_title || notice?.raw_title || notice?.display_title || "")],
    ["pin", String(notice?.pin || "")],
  ];
  if (DDC_AGENCY_RE.test(agencyName)) {
    for (const [field, value] of fields) {
      if (!value) continue;
      for (const match of value.matchAll(DDC_PREFIX_RE)) {
        const borough = BOROUGH_CODE[match[1].toUpperCase()];
        if (!borough) continue;
        return {
          service_boroughs: [borough],
          is_citywide: false,
          basis: "agency_or_code",
          evidence: cleanEvidence(`DDC prefix ${match[0].toUpperCase()} (${field})`),
        };
      }
    }
  }
  if (PARKS_AGENCY_RE.test(agencyName)) {
    for (const [field, value] of fields) {
      if (!value) continue;
      for (const match of value.matchAll(PARKS_TOKEN_RE)) {
        const borough = PARKS_BOROUGH_CODE[match[1].toUpperCase()];
        if (!borough) continue;
        return {
          service_boroughs: [borough],
          is_citywide: false,
          basis: "agency_or_code",
          evidence: cleanEvidence(`Parks prefix ${match[1].toUpperCase()} (${match[0]}, ${field})`),
        };
      }
      if (field === "pin") {
        const pin = value.match(PARKS_PIN_RE);
        if (pin) {
          const borough = PARKS_BOROUGH_CODE[pin[1].toUpperCase()];
          if (borough) {
            return {
              service_boroughs: [borough],
              is_citywide: false,
              basis: "agency_or_code",
              evidence: cleanEvidence(`Parks prefix ${pin[1].toUpperCase()} (${value.trim()})`),
            };
          }
        }
      }
    }
  }
  return null;
}

function facilityGazetteerResult(text) {
  if (!text) return null;
  const boroughs = [];
  const labels = [];
  for (const entry of FACILITY_GAZETTEER) {
    if (!entry.pattern.test(text)) continue;
    boroughs.push(...entry.boroughs);
    if (!labels.includes(entry.label)) labels.push(entry.label);
  }
  const serviceBoroughs = canonicalBoroughList(boroughs);
  if (!serviceBoroughs.length) return null;
  return {
    service_boroughs: serviceBoroughs,
    is_citywide: false,
    basis: "facility_gazetteer",
    evidence: cleanEvidence(labels.join(" / ")),
  };
}

function citywideResult(title, description, pin = "") {
  const parts = [];
  for (const [label, text] of [["Title", title], ["Description", description]]) {
    if (!text) continue;
    const matches = [...text.matchAll(new RegExp(CITYWIDE_SCOPE_RE.source, "gi"))].map((match) => match[0]);
    if (matches.length) parts.push(`${label}: ${[...new Set(matches.map((value) => value.trim()))].join(", ")}`);
  }
  const pinText = String(pin || "");
  if (PREQUALIFIED_LIST_RE.test(title) || PREQUALIFIED_LIST_RE.test(pinText)) {
    const titleToken = title.match(PREQUALIFIED_LIST_RE)?.[0] || "";
    const pinToken = pinText.match(PREQUALIFIED_LIST_RE)?.[0] || "";
    const token = (!titleToken || pinToken) && /\d/.test(pinToken)
      ? pinToken
      : titleToken || pinToken || "PQL";
    parts.push(`Citywide prequalified list (${token.trim()})`);
  }
  if (!parts.length) return null;
  return {
    service_boroughs: [...BIDDER_GEOGRAPHY_BOROUGHS],
    is_citywide: true,
    basis: "citywide_scope",
    evidence: cleanEvidence(parts.join("; ")),
  };
}

/**
 * Classify one notice's bidder service geography from resolved work sites, its title and
 * boilerplate-stripped description, its agency and its published project/pin codes.
 *
 * @param {{ notice?: object, textRow?: object|null, workSites?: object[] }} input
 * @returns {{ service_boroughs: string[], is_citywide: boolean, basis: string, evidence: string }}
 */
export function buildBidderGeography({ notice = {}, textRow = null, workSites = [] } = {}) {
  const exact = exactSiteResult(workSites);
  if (exact) return exact;

  const rawTitle = notice?.short_title || notice?.raw_title || notice?.display_title || textRow?.short_title || "";
  const title = cleanNoticeField(rawTitle, { isTitle: true });
  const descriptionFields = DESCRIPTION_FIELDS.map((field) => textRow?.[field] ?? notice?.[field]);
  const plainDescription = textRow?.description ?? notice?.description;
  if (plainDescription) descriptionFields.push(plainDescription);
  const description = descriptionFields
    .map((raw) => cleanNoticeField(raw, { isTitle: false }))
    .filter(Boolean)
    .join(" ");

  const titleBoroughs = boroughMatches(title);
  const descriptionBoroughs = boroughMatches(description);
  if (titleBoroughs.length || descriptionBoroughs.length) {
    const evidenceParts = [];
    if (titleBoroughs.length) evidenceParts.push(evidenceForFieldMatches("Title", titleBoroughs));
    if (descriptionBoroughs.length) {
      evidenceParts.push(evidenceForFieldMatches("Description", descriptionBoroughs));
    }
    return {
      service_boroughs: canonicalBoroughList([
        ...titleBoroughs.map((match) => match.borough),
        ...descriptionBoroughs.map((match) => match.borough),
      ]),
      is_citywide: false,
      basis: "named_borough",
      evidence: cleanEvidence(evidenceParts.join("; ")),
    };
  }

  const agencyName = String(notice?.agency_name || "");
  const agency = agencyOrCodeResult(notice, agencyName);
  if (agency) return agency;

  const text = `${title} ${description}`.trim();
  const facility = facilityGazetteerResult(text);
  if (facility) return facility;

  const citywide = citywideResult(title, description, notice?.pin);
  if (citywide) return citywide;

  return {
    service_boroughs: [],
    is_citywide: false,
    basis: "unspecified",
    evidence: "",
  };
}

/**
 * Attach `bidder_geography` to every notice and describe the cohort by basis.
 *
 * @param {object[]} notices notices already carrying any strict `work_sites`
 * @param {{ textRows?: object[]|null, asOf: string, observedAt?: string|null, sourceUrl?: string|null }} options
 */
export function attachOpenNoticeBidderGeography(notices = [], options = {}) {
  const { textRows = null, asOf, observedAt = null, sourceUrl = null } = options;
  const byId = new Map(
    (Array.isArray(textRows) ? textRows : []).map((row) => [String(row?.request_id || ""), row]),
  );
  const byBasis = Object.fromEntries(BIDDER_GEOGRAPHY_BASES.map((basis) => [basis, 0]));
  let specified = 0;
  const published = (Array.isArray(notices) ? notices : []).map((notice) => {
    const result = buildBidderGeography({
      notice,
      textRow: byId.get(String(notice?.request_id || "")) || null,
      workSites: Array.isArray(notice?.work_sites) ? notice.work_sites : [],
    });
    byBasis[result.basis] += 1;
    if (result.basis !== "unspecified") specified += 1;
    return { ...notice, bidder_geography: result };
  });
  const total = published.length;
  return {
    notices: published,
    coverage: {
      schema: OPEN_NOTICE_BIDDER_GEOGRAPHY_COVERAGE_SCHEMA,
      state: "measured",
      rule_version: OPEN_NOTICE_BIDDER_GEOGRAPHY_RULE_VERSION,
      rule: OPEN_NOTICE_BIDDER_GEOGRAPHY_RULE,
      source: "city_record_notice_title_description_agency_code",
      source_url: sourceUrl,
      as_of: asOf,
      observed_at: observedAt,
      open_notices: total,
      available: specified,
      missing: total - specified,
      by_basis: byBasis,
    },
  };
}
