import { agencyComparisonKey, resolveAgencyIdentity } from "./agency_identity.mjs";
import { exactAgency } from "./procurement_evidence.mjs";
import { CHECKBOOK_SPELLING_REVIEW } from "./agency_procurement_history.mjs";

export const AGENCY_DEMAND_HIERARCHY_SCHEMA = "cityscroll.agency_demand_hierarchy.v1";
export const AGENCY_DEMAND_HIERARCHY_RULE_VERSION = "agency-demand-hierarchy-v1";
export const AGENCY_DEMAND_HIERARCHY_MAX_BYTES = 128 * 1024;
export const STANDING_LIST_MIN_DAYS_AHEAD = 366;
export const STANDING_LIST_METHODS = Object.freeze([
  "Request for Qualifications",
  "Competitive Sealed Proposals/Pre-Qualified List",
  "Competitive Sealed Bids/Pre-Qualified List",
]);
export const STANDING_LIST_RULE = Object.freeze({
  id: "pql_or_rfq_far_future_due_v1",
  methods: STANDING_LIST_METHODS,
  min_days_ahead: STANDING_LIST_MIN_DAYS_AHEAD,
  description:
    "Marks an open solicitation as a standing list when its selection method is a Request for Qualifications or Pre-Qualified List and its due date is more than 365 days after the snapshot date (capturing placeholder closing years such as 2040, 2099, and 9999 while keeping near-term PQL bids with concrete closing dates in closing open counts).",
});
export const AWARD_HISTORY_AMOUNT_BASIS = "award_notice_printed_amount";
export const AWARD_HISTORY_AMOUNT_LABEL = "Award notices as printed in the City Record (not payments)";
export const AWARD_HISTORY_WINDOW_MONTHS = 24;

export const DISCIPLINES = Object.freeze([
  "Tech & IT",
  "Design, Creative & Media",
  "Consulting & Prof. Services",
  "Construction & Trades",
  "Human Services",
  "Goods & Equipment",
]);

export const CANONICAL_AGENCY_LABELS = Object.freeze({
  "parks-and-recreation": "Parks and Recreation",
  "information-technology-and-telecommunications": "Tech & Innovation (OTI/DoITT)",
  "fire-department": "Fire Department (FDNY)",
});

const NOT_ONE_AGENCY_IDS = Object.freeze(["community-boards"]);

const REVIEWED_AGENCY_ALIASES = Object.freeze({
  "dpr c": "parks-and-recreation",
  dprc: "parks-and-recreation",
  "fire department of new york": "fire-department",
  "office of technology and innovation": "information-technology-and-telecommunications",
  "office of technology and innovation oti doitt": "information-technology-and-telecommunications",
});

const REVIEWED_PLAN_CODE_ALIASES = Object.freeze({
  DPRC: "parks-and-recreation",
});

const CATEGORY_BASE = Object.freeze({
  humanServices: 8,
  construction: 8,
  constructionRelated: 4,
  goods: 4,
  goodsAndServices: 2,
});

const RULES = Object.freeze({
  "Tech & IT": [
    [/\b(?:software|saas|middleware|firmware)\b/, 4],
    [/\b(?:information technology|technology services|tech services)\b/, 4],
    [/\b(?:it consulting|it services|it support|it staffing|it equipment|other it|it storage|it solutions|it infrastructure|it security)\b/, 5],
    [/\b(?:computer supplies|computer equipment|computer|computers|computing)\b/, 3],
    [/\b(?:application|applications)\s+(?:development|maintenance|support|management|modernization|services|software|hosting)\b/, 4],
    [/\b(?:cyber\s?security|cybersecurity|information security)\b/, 5],
    [/\b(?:telecommunications?|telecom|network|networks|networking)\b/, 3],
    [/\b(?:data\s+(?:analytics|management|engineering|science|platform|warehouse|migration)|analytics|business intelligence)\b/, 3],
    [/\b(?:cloud|database|databases|server|servers|data center|systems integration|system integration|erp|crm)\b/, 3],
    [/\b(?:artificial intelligence|machine learning|ai)\b/, 4],
    [/\b(?:website|web development|web design|app development|mobile app|portal|digital services|digitization|automation)\b/, 3],
    [/\b(?:software licenses?|license renewals?|maintenance software|software maintenance|backup|archive|storage software)\b/, 4],
    [/\b(?:help desk|managed services|technical support)\b/, 3],
    [/\b(?:hardware)\b/, 2],
  ],
  "Design, Creative & Media": [
    [/\b(?:graphic design|graphic arts?|graphic production|visual communications?|communication design|design services|creative services|creative development|creative|branding|brand strategy|brand identity|rebranding)\b/, 5],
    [/\b(?:design)\s+(?:of|services?|development|work)\b/, 5],
    [/\b(?:interior design|fashion design|product design|industrial design|ux design|ui design|ux designer|ux research(?:er)?|ui ux|user experience|user interface|web design)\b/, 5],
    [/\b(?:media\s+(?:buying|buyer|campaigns?|planning|placement|strategy|services|and\s+market\s+research)|social\s+media|multimedia|multi\s+media)\b/, 6],
    [/\b(?:advertising|marketing|public relations|communications campaign|media relations|promotions?)\b/, 4],
    [/\b(?:photography|photo|videography|video production|video editing|video psa|film production|motion pictures?|audio production|media production|podcast|animation|illustration|artwork|mural|public art|content creation)\b/, 6],
    [/\b(?:exhibit design|exhibition design|exhibition|wayfinding|signage|environmental graphics?|typography|publication design)\b/, 4],
    [/\b(?:event|events|entertainment)\b/, 2],
    [/\b(?:design)\b/, 4],
  ],
  "Consulting & Prof. Services": [
    [/\b(?:consulting|consultant|consultants|advisory services|advisory)\b/, 5],
    [/\b(?:professional services)\b/, 4],
    [/\b(?:legal services|legal aid|attorney|law firm|litigation|counsel|mediation|arbitration)\b/, 5],
    [/\b(?:audit|auditing|accounting|actuarial|financial advisory|financial services|investment|treasury)\b/, 4],
    [/\b(?:management consulting|program management|project management|strategic planning|business process|organizational|feasibility|research|evaluation|assessment|survey|analysis)\b/, 4],
    [/\b(?:training|staffing|temporary staffing|recruitment|human capital|translation|interpretation|technical writing|editorial)\b/, 3],
    [/\b(?:inspection|testing|quality assurance|compliance|accreditation|engineering services|architectural consulting|planning services|urban planning)\b/, 3],
    [/\b(?:policy|governance|facilitation|stakeholder engagement|community engagement)\b/, 3],
    [/\b(?:procurement services|contract management|administrative services|management services|law enforcement|guard services|security guard)\b/, 3],
  ],
  "Construction & Trades": [
    [/\b(?:construction|reconstruction)\b/, 6],
    [/\b(?:rehabilitation|renovation|repair|replacement|restoration)\b/, 4],
    [/\b(?:roofing|plumbing|electrical|masonry|concrete|steel|ironwork|welding|carpentry|painting|plastering|glazing|flooring|tiling)\b/, 5],
    [/\b(?:paving|asphalt|sidewalk|curb|roadway|bridge|tunnel|sewer|water main|drainage|excavation|demolition|site work|earthwork|foundation|structural)\b/, 5],
    [/\b(?:hvac|heating|ventilation|air conditioning|boiler|pumping station|water heater|generator|elevator|escalator)\b/, 4],
    [/\b(?:landscaping|irrigation|tree planting|planting|playground|park|parking lot|fence|fencing|ramp|stairs|pavilion|restroom building|facade|window|windows|door|doors)\b/, 3],
    [/\b(?:maintenance and repair)\b/, 4],
  ],
  "Human Services": [
    [/\b(?:human services|client services?|social services|housing services|supportive housing|scatter site)\b/, 8],
    [/\b(?:homeless|homelessness|shelter|shelters)\b/, 5],
    [/\b(?:youth|child|children|family|families|senior|seniors|elderly|aging|disability|disabilities|disabled|veteran|veterans)\b/, 4],
    [/\b(?:mental health|behavioral health|substance|addiction|health services|medical services|clinical services|nursing|dental|primary care)\b/, 6],
    [/\b(?:job placement|employment services|workforce|job training|vocational|reentry|adult education|literacy|tutoring|student services|education services|education and training|training services|instructional services|cosmetology|barbering)\b/, 5],
    [/\b(?:food|meal|meals|nutrition|pantry)\b/, 3],
    [/\b(?:case management|outreach|counseling|victim|domestic violence|crisis|community services|supportive housing|shelter services|prevention)\b/, 4],
  ],
  "Goods & Equipment": [
    [/\b(?:goods)\b/, 5],
    [/\b(?:supplies|equipment|materials|products)\b/, 3],
    [/\b(?:furniture|furnishings|appliances?|uniforms?|clothing|footwear|vehicles?|truck|truck|automobile|machinery|tools|hardware)\b/, 4],
    [/\b(?:purchase of|procurement of|supply of)\b/, 3],
    [/\b(?:office supplies|medical supplies|safety supplies|cleaning supplies|janitorial supplies|food supplies)\b/, 4],
    [/\b(?:books|publications|periodicals|subscriptions)\b/, 3],
    [/\b(?:medical equipment|laboratory equipment|lab equipment|fire fighting equipment|emergency management equipment|safety equipment|communication equipment|audiovisual equipment)\b/, 4],
    [/\b(?:equipment maintenance|equipment and supplies|equipment and accessories)\b/, 3],
  ],
});

const GUARDS = Object.freeze([
  [/\broof(?:ing|s)?\s+systems?\b|\broofing\b/, "Construction & Trades"],
  [/\bpersonal\s+safety\s+systems?\b|\brope\s+bags?\b/, "Goods & Equipment"],
  [
    /\b(?:design\s+build|design\s+services\s+during\s+construction|architectural\s+design|engineering\s+design|preliminary\s+design|final\s+design|technical\s+design|design\s+validation|structural\s+design|landscape\s+architecture|landscape\s+design|architecture\s+and\s+engineering)\b/,
    "Construction & Trades",
  ],
  [
    /\b(?:design\s+of\s+(?:sewer|water|bridge|road|street|park|playground|pump|building|facility|ribbed|stormwater)|dewatering|wastewater|pumping\s+station|roadway|highway|sidewalk|tunnel|crosswalk)\b/,
    "Construction & Trades",
  ],
]);

const DISCIPLINE_TIE_ORDER = Object.freeze([
  "Tech & IT",
  "Construction & Trades",
  "Human Services",
  "Design, Creative & Media",
  "Consulting & Prof. Services",
  "Goods & Equipment",
]);

const TECH_PHRASE_OVERRIDES = Object.freeze([
  [/\bcomputer\s+(?:supplies|equipment)\b/, "Tech & IT"],
  [/\bother\s+it\b/, "Tech & IT"],
  [/\bit\s+(?:consulting|equipment|storage|services|support|solutions|infrastructure|security|products)\b/, "Tech & IT"],
  [/\b(?:software|information technology(?: services)?|it consulting|application development|cybersecurity|data analytics|systems integration|information system)\b/, "Tech & IT"],
]);

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const STANDING_LIST_METHOD_RE = /pre-?qualified list|request for qualifications/i;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function extractIsoDay(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  return match ? match[1] : null;
}

export function isStandingList(row, asOfDay) {
  const method = String(
    row?.selection_method_description || row?.selection_method || row?.method || "",
  ).trim();
  if (!STANDING_LIST_METHOD_RE.test(method)) return false;
  const dueDay = extractIsoDay(row?.due_date || row?.due || "");
  const refDay = extractIsoDay(asOfDay || "");
  if (!dueDay || !refDay) return false;
  const dueMs = Date.parse(`${dueDay}T00:00:00.000Z`);
  const refMs = Date.parse(`${refDay}T00:00:00.000Z`);
  if (!Number.isFinite(dueMs) || !Number.isFinite(refMs)) return false;
  return (dueMs - refMs) >= STANDING_LIST_MIN_DAYS_AHEAD * MS_PER_DAY;
}

function subtractMonthsIso(isoDay, months) {
  const day = extractIsoDay(isoDay);
  if (!day) return null;
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(5, 7));
  const date = Number(day.slice(8, 10));
  const utc = new Date(Date.UTC(year, month - 1 - months, date));
  return utc.toISOString().slice(0, 10);
}

function parseNoticeDollarAmount(raw) {
  if (raw == null || raw === "") return null;
  const cleaned = typeof raw === "number" ? raw : Number(String(raw).replace(/[$,\s]/g, ""));
  if (!Number.isFinite(cleaned) || cleaned < 0) return null;
  return Math.round(cleaned * 100) / 100;
}

function roundDollars(value) {
  return Math.round(value * 100) / 100;
}

function extractNoticeCategory(notice) {
  const candidate = notice?.main_commodity_category?.label
    || notice?.main_commodity
    || notice?.category_description
    || notice?.category
    || null;
  if (typeof candidate !== "string") return null;
  const trimmed = candidate.trim();
  return trimmed || null;
}

function awardRowsFromSource(awardNotices) {
  if (!awardNotices) return null;
  if (Array.isArray(awardNotices)) return awardNotices;
  if (Array.isArray(awardNotices.rows)) return awardNotices.rows;
  if (Array.isArray(awardNotices.notices)) return awardNotices.notices;
  return null;
}

function normalizeText(value) {
  return String(value ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function sortedObject(value) {
  return Object.fromEntries(
    Object.entries(value || {}).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
  );
}

function validDay(value) {
  return typeof value === "string" && ISO_DAY.test(value) ? value : null;
}

function instantOf(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

export function maxInstant(values) {
  const instants = values.map(instantOf).filter(Boolean).sort((left, right) => Date.parse(right) - Date.parse(left));
  return instants[0] || null;
}

function noticeFields(input) {
  if (typeof input === "string") return { title: input, commodity: "", category: "", industry: "" };
  const notice = input && typeof input === "object" ? input : {};
  const title = [
    notice.display_title,
    notice.short_title,
    notice.raw_title,
    notice.procurement_name,
    notice.name,
    notice.title,
  ].filter((value) => typeof value === "string" && value.trim()).join(" ");
  const commodity = [
    notice.main_commodity_category?.label,
    notice.main_commodity,
    notice.category,
  ].filter((value) => typeof value === "string" && value.trim()).join(" ");
  const category = [notice.category_description].filter((value) => typeof value === "string" && value.trim()).join(" ");
  const industry = [notice.industry].filter((value) => typeof value === "string" && value.trim()).join(" ");
  return { title, commodity, category, industry };
}

function categoryBaseScores(category, industry) {
  const scores = Object.fromEntries(DISCIPLINES.map((discipline) => [discipline, 0]));
  const cat = normalizeText(category);
  if (cat.includes("human services") && !cat.includes("other than human services")) {
    scores["Human Services"] += CATEGORY_BASE.humanServices;
  }
  if (/\bconstruction construction services\b|\bconstruction services\b/.test(cat)) {
    scores["Construction & Trades"] += CATEGORY_BASE.construction;
  } else if (cat.includes("construction related services")) {
    scores["Construction & Trades"] += CATEGORY_BASE.constructionRelated;
  } else if (/\bconstruction\b/.test(cat)) {
    scores["Construction & Trades"] += CATEGORY_BASE.construction;
  }
  if (cat === "goods") scores["Goods & Equipment"] += CATEGORY_BASE.goods;
  else if (cat.includes("goods and services") || cat.includes("goods and service")) {
    scores["Goods & Equipment"] += CATEGORY_BASE.goodsAndServices;
  } else if (/\bgoods\b/.test(cat)) scores["Goods & Equipment"] += Math.max(CATEGORY_BASE.goodsAndServices, 3);
  if (cat.includes("services other than human services")) scores["Consulting & Prof. Services"] += 1;

  const ind = normalizeText(industry);
  if (/\bconstruction related\b/.test(ind)) scores["Construction & Trades"] += CATEGORY_BASE.constructionRelated;
  else if (/\bconstruction\b/.test(ind)) scores["Construction & Trades"] += 5;
  if (/\bhuman services\b/.test(ind)) scores["Human Services"] += 5;
  if (/\bgoods\b/.test(ind)) scores["Goods & Equipment"] += 3;
  if (/\bprofessional services\b/.test(ind)) scores["Consulting & Prof. Services"] += 2;
  return scores;
}

export function classifyDiscipline(input) {
  const fields = noticeFields(input);
  const combined = normalizeText([fields.title, fields.commodity, fields.industry].join(" "));
  if (!combined) return "Consulting & Prof. Services";

  for (const [pattern, discipline] of GUARDS) {
    if (pattern.test(combined)) return discipline;
  }
  for (const [pattern, discipline] of TECH_PHRASE_OVERRIDES) {
    if (pattern.test(combined)) return discipline;
  }

  const scores = categoryBaseScores(fields.category, fields.industry);
  for (const discipline of DISCIPLINES) {
    for (const [pattern, weight] of RULES[discipline]) {
      if (pattern.test(combined)) scores[discipline] += weight;
    }
  }
  if (combined.includes("construction related")) scores["Construction & Trades"] += 1;

  let best = "Consulting & Prof. Services";
  let bestScore = 0;
  for (const discipline of DISCIPLINE_TIE_ORDER) {
    if (scores[discipline] > bestScore) {
      best = discipline;
      bestScore = scores[discipline];
    }
  }
  return best;
}

function addKey(map, key, id) {
  if (!key) return;
  const existing = map.get(key);
  if (existing && existing !== id) map.set(key, null);
  else if (!map.has(key)) map.set(key, id);
}

export function createAgencyResolver({ crosswalk = {}, history = null, planIndex = null } = {}) {
  const historyByKey = new Map();
  for (const agency of history?.agencies || []) {
    const id = agency?.agency_id;
    if (!id) continue;
    for (const spelling of [
      agency.display_name,
      agency.agency_name,
      ...(agency.city_record_spellings || []),
      ...(agency.checkbook_spellings || []),
    ]) addKey(historyByKey, agencyComparisonKey(spelling), id);
  }
  const planByKey = new Map();
  for (const agency of planIndex?.agencies || []) {
    if (!agency?.agency_id) continue;
    addKey(planByKey, agencyComparisonKey(agency.agency_code), agency.agency_id);
    for (const name of agency.published_names || []) addKey(planByKey, agencyComparisonKey(name), agency.agency_id);
  }
  const checkbookByKey = new Map();
  for (const [spelling, review] of Object.entries(CHECKBOOK_SPELLING_REVIEW)) {
    addKey(checkbookByKey, agencyComparisonKey(spelling), review.agency_id);
  }
  const reviewedByKey = new Map(Object.entries(REVIEWED_AGENCY_ALIASES).map(([key, id]) => [key, id]));
  for (const [code, id] of Object.entries(REVIEWED_PLAN_CODE_ALIASES)) {
    reviewedByKey.set(agencyComparisonKey(code), id);
    reviewedByKey.set(normalizeText(code), id);
  }

  return function resolve(label) {
    const raw = typeof label === "string" ? label.trim() : "";
    if (!raw) return { agency_id: null, agency_name: null, basis: null };
    const key = agencyComparisonKey(raw);
    if (reviewedByKey.has(key)) return { agency_id: reviewedByKey.get(key), agency_name: raw, basis: "reviewed_alias" };
    if (reviewedByKey.has(normalizeText(raw))) {
      return { agency_id: reviewedByKey.get(normalizeText(raw)), agency_name: raw, basis: "reviewed_alias" };
    }
    if (historyByKey.has(key)) return { agency_id: historyByKey.get(key), agency_name: raw, basis: "history_spelling" };
    if (historyByKey.has(normalizeText(raw))) {
      return { agency_id: historyByKey.get(normalizeText(raw)), agency_name: raw, basis: "history_spelling" };
    }
    if (planByKey.has(key)) return { agency_id: planByKey.get(key), agency_name: raw, basis: "plan_spelling" };
    if (planByKey.has(normalizeText(raw))) {
      return { agency_id: planByKey.get(normalizeText(raw)), agency_name: raw, basis: "plan_spelling" };
    }
    const exact = exactAgency(raw, crosswalk);
    if (exact) return { agency_id: exact, agency_name: raw, basis: "crosswalk_exact" };
    if (checkbookByKey.has(key)) return { agency_id: checkbookByKey.get(key), agency_name: raw, basis: "checkbook_review" };
    const resolved = resolveAgencyIdentity(raw);
    return { agency_id: resolved.canonical_id, agency_name: resolved.canonical_name, basis: "resolved_name" };
  };
}

function passportRequests(passportDiscovery) {
  if (!passportDiscovery) return null;
  if (Array.isArray(passportDiscovery)) return passportDiscovery;
  if (Array.isArray(passportDiscovery.requests)) return passportDiscovery.requests;
  if (Array.isArray(passportDiscovery.rows)) return passportDiscovery.rows;
  return null;
}

function agencyLabel(id, hints, historyById, crosswalk) {
  if (CANONICAL_AGENCY_LABELS[id]) return CANONICAL_AGENCY_LABELS[id];
  const history = historyById.get(id);
  if (history?.display_name) return history.display_name;
  const cw = crosswalk?.[id];
  if (cw?.canonical_name) return cw.canonical_name;
  const hint = hints.find((value) => typeof value === "string" && value.trim());
  if (hint) return hint.trim();
  return id.split("-").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
}

export function buildAgencyDemandHierarchy({
  openSolicitations,
  passportDiscovery = null,
  planIndex,
  agencyHistory,
  firstPaymentTiming = null,
  awardNotices = null,
  smallPurchases = null,
  crosswalk = {},
  generatedAt = null,
} = {}) {
  if (!openSolicitations || !Array.isArray(openSolicitations.notices)) {
    throw new Error("agency demand hierarchy requires money_open_solicitations notices");
  }
  if (!planIndex || !Array.isArray(planIndex.agencies)) {
    throw new Error("agency demand hierarchy requires the procurement plan index");
  }
  if (!agencyHistory || !Array.isArray(agencyHistory.agencies)) {
    throw new Error("agency demand hierarchy requires per-agency procurement history");
  }
  const resolveAgency = createAgencyResolver({ crosswalk, history: agencyHistory, planIndex });
  const historyById = new Map(agencyHistory.agencies.map((agency) => [agency.agency_id, agency]));
  const passportList = passportRequests(passportDiscovery);
  const passportAvailable = Array.isArray(passportList);
  const payAgencies = Array.isArray(firstPaymentTiming?.agencies) ? firstPaymentTiming.agencies : null;
  const payAvailable = Array.isArray(payAgencies);
  const awardList = awardRowsFromSource(awardNotices);
  const awardsAvailable = Array.isArray(awardList);
  const smallPurchasesAvailable = Boolean(smallPurchases?.available && Array.isArray(smallPurchases?.agencyRows));
  const smallPurchasesByAgency = new Map(
    smallPurchasesAvailable
      ? smallPurchases.agencyRows.map((entry) => [entry.agency_id, entry.marker])
      : [],
  );

  const openAsOfDay = validDay(openSolicitations.open_as_of)
    || extractIsoDay(openSolicitations.generated_at)
    || validDay(agencyHistory.as_of)
    || extractIsoDay(generatedAt);

  const zeroDisciplines = () => Object.fromEntries(DISCIPLINES.map((discipline) => [discipline, 0]));
  const zeroAwardDisciplines = () => Object.fromEntries(
    DISCIPLINES.map((discipline) => [discipline, { count: 0, amount_dollars: 0 }]),
  );

  const rows = new Map();
  const ensureRow = (id, hint) => {
    if (!id) return null;
    if (!rows.has(id)) {
      rows.set(id, {
        id,
        hints: [],
        aliases: new Set(),
        open_cr: 0,
        open_pp: 0,
        open_standing_cr: 0,
        open_standing_pp: 0,
        disciplines: zeroDisciplines(),
        disciplines_standing: zeroDisciplines(),
        disciplines_without_standing: zeroDisciplines(),
        planned: { total: 0, ll63: 0, ll1_mwbe: 0 },
        inPlan: false,
        inHistory: false,
        inPay: false,
        notices_24m: null,
        median_window_days: null,
        pay_median_days: null,
        pay_state: "unavailable",
        pay_n: null,
        pay_median_n: null,
        awards_24m: awardsAvailable
          ? {
              count: 0,
              amount_dollars: 0,
              notices_with_category: 0,
              by_discipline: zeroAwardDisciplines(),
              by_category: new Map(),
            }
          : null,
      });
    }
    const row = rows.get(id);
    if (typeof hint === "string" && hint.trim()) {
      row.hints.push(hint.trim());
      row.aliases.add(hint.trim());
    }
    return row;
  };

  for (const agency of agencyHistory.agencies) {
    const row = ensureRow(agency.agency_id, agency.display_name);
    if (!row) continue;
    row.inHistory = true;
    row.aliases.add(agency.display_name);
    for (const spelling of [...(agency.city_record_spellings || []), ...(agency.checkbook_spellings || [])]) {
      if (typeof spelling === "string" && spelling.trim()) row.aliases.add(spelling.trim());
    }
    row.notices_24m = Number.isInteger(agency.solicitations?.notices) ? agency.solicitations.notices : null;
    row.median_window_days = Number.isFinite(agency.response_window?.median_calendar_days)
      ? agency.response_window.median_calendar_days
      : null;
  }

  for (const agency of planIndex.agencies) {
    let resolvedId = agency.agency_id || null;
    let hint = agency.published_names?.[0] || agency.agency_code || null;
    if (!resolvedId) {
      const reviewed = REVIEWED_PLAN_CODE_ALIASES[agency.agency_code];
      if (reviewed) {
        resolvedId = reviewed;
      } else {
        for (const candidate of [...(agency.published_names || []), agency.agency_code]) {
          if (!candidate) continue;
          const resolved = resolveAgency(candidate);
          if (resolved.agency_id && resolved.basis !== "resolved_name") {
            resolvedId = resolved.agency_id;
            break;
          }
          if (!resolvedId && resolved.agency_id) resolvedId = resolved.agency_id;
        }
      }
    }
    if (!resolvedId) continue;
    const row = ensureRow(resolvedId, hint);
    if (!row) continue;
    row.inPlan = true;
    if (agency.agency_code) row.aliases.add(String(agency.agency_code).trim());
    for (const name of agency.published_names || []) {
      if (typeof name === "string" && name.trim()) row.aliases.add(name.trim());
    }
    const ll63 = Number(agency.by_source?.ll63?.rows_listable) || 0;
    const ll1 = Number(agency.by_source?.ll1?.rows_listable) || 0;
    row.planned.ll63 += ll63;
    row.planned.ll1_mwbe += ll1;
    row.planned.total += ll63 + ll1;
  }

  const openRows = [];
  for (const notice of openSolicitations.notices) {
    const res = resolveAgency(notice.agency_name);
    if (!res.agency_id) throw new Error(`open notice ${notice.request_id || "?"} has no resolvable agency`);
    const row = ensureRow(res.agency_id, notice.agency_name);
    row.aliases.add(String(notice.agency_name || "").trim());
    row.open_cr += 1;
    const discipline = classifyDiscipline(notice);
    row.disciplines[discipline] += 1;
    const standing = isStandingList(notice, openAsOfDay);
    if (standing) {
      row.open_standing_cr += 1;
      row.disciplines_standing[discipline] += 1;
    } else {
      row.disciplines_without_standing[discipline] += 1;
    }
    openRows.push({
      id: String(notice.request_id || notice.pin || "").trim(),
      source: "city_record",
      agency_id: res.agency_id,
      due_date: extractIsoDay(notice.due_date || ""),
      standing_list: standing,
    });
  }

  const passportCounts = passportAvailable ? { accepted: 0, rejected: 0 } : null;
  if (passportAvailable) {
    for (const request of passportList) {
      const res = resolveAgency(request.agency);
      if (!res.agency_id) {
        passportCounts.rejected += 1;
        continue;
      }
      const row = ensureRow(res.agency_id, request.agency);
      if (typeof request.agency === "string" && request.agency.trim()) row.aliases.add(request.agency.trim());
      row.open_pp += 1;
      const discipline = classifyDiscipline(request);
      row.disciplines[discipline] += 1;
      const standing = isStandingList(request, openAsOfDay);
      if (standing) {
        row.open_standing_pp += 1;
        row.disciplines_standing[discipline] += 1;
      } else {
        row.disciplines_without_standing[discipline] += 1;
      }
      openRows.push({
        id: String(request.id || request.rfp_id || request.epin || "").trim(),
        source: "passport",
        agency_id: res.agency_id,
        due_date: extractIsoDay(request.due || request.due_date || ""),
        standing_list: standing,
      });
      passportCounts.accepted += 1;
    }
  }
  openRows.sort((left, right) => (
    (left.source < right.source ? -1 : left.source > right.source ? 1 : 0)
    || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  ));

  let awardsWindow = null;
  let awardsAsOf = null;
  let awardsGeneratedAt = null;
  const totalAwardsByDiscipline = zeroAwardDisciplines();
  const totalAwardsByCategory = new Map();
  let totalAwardsCount = 0;
  let totalAwardsDollars = 0;
  let totalAwardsWithAmount = 0;
  let totalAwardsWithCategory = 0;
  let totalAwardsAgencies = 0;
  if (awardsAvailable) {
    const awardsMeta = !Array.isArray(awardNotices) ? awardNotices : null;
    awardsGeneratedAt = instantOf(awardsMeta?.materialized_at || awardsMeta?.generated_at);
    let maxStartDay = null;
    for (const notice of awardList) {
      const day = extractIsoDay(notice?.start_date || "");
      if (day && (!maxStartDay || day > maxStartDay)) maxStartDay = day;
    }
    awardsAsOf = extractIsoDay(awardsMeta?.source_snapshot?.snapshot_date || "")
      || extractIsoDay(awardsGeneratedAt || "")
      || maxStartDay;
    const startInclusive = awardsAsOf ? subtractMonthsIso(awardsAsOf, AWARD_HISTORY_WINDOW_MONTHS) : null;
    awardsWindow = awardsAsOf && startInclusive
      ? { months: AWARD_HISTORY_WINDOW_MONTHS, start_inclusive: startInclusive, end_inclusive: awardsAsOf }
      : null;
    for (const notice of awardList) {
      if (String(notice?.type_of_notice_description || "").trim().toLowerCase() !== "award") continue;
      const startDay = extractIsoDay(notice?.start_date || "");
      if (awardsWindow && (!startDay || startDay < awardsWindow.start_inclusive || startDay > awardsWindow.end_inclusive)) {
        continue;
      }
      const res = resolveAgency(notice.agency_name);
      if (!res.agency_id || NOT_ONE_AGENCY_IDS.includes(res.agency_id)) continue;
      const row = ensureRow(res.agency_id, notice.agency_name);
      if (!row || !row.awards_24m) continue;
      const amount = parseNoticeDollarAmount(notice.contract_amount);
      const dollars = amount ?? 0;
      const discipline = classifyDiscipline(notice);
      const category = extractNoticeCategory(notice);

      row.awards_24m.count += 1;
      row.awards_24m.amount_dollars = roundDollars(row.awards_24m.amount_dollars + dollars);
      row.awards_24m.by_discipline[discipline].count += 1;
      row.awards_24m.by_discipline[discipline].amount_dollars = roundDollars(
        row.awards_24m.by_discipline[discipline].amount_dollars + dollars,
      );

      totalAwardsCount += 1;
      totalAwardsDollars = roundDollars(totalAwardsDollars + dollars);
      if (amount !== null) totalAwardsWithAmount += 1;
      totalAwardsByDiscipline[discipline].count += 1;
      totalAwardsByDiscipline[discipline].amount_dollars = roundDollars(
        totalAwardsByDiscipline[discipline].amount_dollars + dollars,
      );

      if (category) {
        row.awards_24m.notices_with_category += 1;
        totalAwardsWithCategory += 1;
        const agCat = row.awards_24m.by_category.get(category) || { count: 0, amount_dollars: 0 };
        agCat.count += 1;
        agCat.amount_dollars = roundDollars(agCat.amount_dollars + dollars);
        row.awards_24m.by_category.set(category, agCat);

        const totCat = totalAwardsByCategory.get(category) || { count: 0, amount_dollars: 0 };
        totCat.count += 1;
        totCat.amount_dollars = roundDollars(totCat.amount_dollars + dollars);
        totalAwardsByCategory.set(category, totCat);
      }
    }
  }

  const payExcluded = [];
  if (payAvailable) {
    for (const entry of payAgencies) {
      const res = resolveAgency(entry.agency);
      const id = res.agency_id;
      if (!id) {
        payExcluded.push(entry.agency);
        continue;
      }
      if (NOT_ONE_AGENCY_IDS.includes(id)) {
        payExcluded.push(entry.agency);
        continue;
      }
      let row = rows.get(id);
      if (!row) row = ensureRow(id, entry.agency);
      if (!row) continue;
      row.inPay = true;
      row.aliases.add(String(entry.agency || "").trim());
      row.pay_median_days = Number.isFinite(entry.median_days_to_first_payment)
        ? entry.median_days_to_first_payment
        : null;
      row.pay_state = typeof entry.median_state === "string" && entry.median_state.trim()
        ? entry.median_state.trim()
        : (row.pay_median_days == null ? "over_6_months" : "measured");
      row.pay_n = Number.isInteger(entry.contracts) ? entry.contracts : null;
      row.pay_median_n = Number.isInteger(entry.median_basis_contracts) ? entry.median_basis_contracts : null;
    }
  }

  const totalsDisciplines = zeroDisciplines();
  const totalsDisciplinesStanding = zeroDisciplines();
  const totalsDisciplinesWithoutStanding = zeroDisciplines();
  const totals = {
    agencies: 0,
    open_cr: 0,
    open_pp: passportAvailable ? 0 : null,
    open_total: 0,
    open_standing_cr: 0,
    open_standing_pp: passportAvailable ? 0 : null,
    open_standing_total: 0,
    open_closing_cr: 0,
    open_closing_pp: passportAvailable ? 0 : null,
    open_closing_total: 0,
    disciplines: totalsDisciplines,
    disciplines_standing: totalsDisciplinesStanding,
    disciplines_without_standing: totalsDisciplinesWithoutStanding,
    planned_fy27: { total: 0, ll63: 0, ll1_mwbe: 0 },
    notices_24m: 0,
    history_agencies: 0,
    agencies_with_open: 0,
    agencies_with_open_without_standing: 0,
    agencies_with_planned: 0,
    awards_24m: null,
    small_purchases: null,
  };
  let smallMatchedContracts = 0;
  let smallMatchedCount = 0;
  let smallMatchedAgencies = 0;
  const smallMatchedByMethod = smallPurchasesAvailable
    ? Object.fromEntries((smallPurchases.totals?.method_labels || []).map((label) => [label, 0]))
    : null;

  const agencies = [...rows.values()]
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
    .map((row) => {
      const label = agencyLabel(row.id, row.hints, historyById, crosswalk);
      const aliases = [...new Set([...row.aliases, label].filter(Boolean))].sort();
      const openPp = passportAvailable ? row.open_pp : null;
      const openTotal = row.open_cr + (openPp ?? 0);
      const openStandingPp = passportAvailable ? row.open_standing_pp : null;
      const openStandingTotal = row.open_standing_cr + (openStandingPp ?? 0);
      const openClosingCr = row.open_cr - row.open_standing_cr;
      const openClosingPp = passportAvailable ? row.open_pp - row.open_standing_pp : null;
      const openClosingTotal = openTotal - openStandingTotal;
      const disciplines = sortedObject(row.disciplines);
      const nonZeroCounts = (map) => sortedObject(
        Object.fromEntries(DISCIPLINES.filter((discipline) => map[discipline] > 0).map((discipline) => [discipline, map[discipline]])),
      );
      const disciplinesStanding = nonZeroCounts(row.disciplines_standing);
      const disciplinesWithoutStanding = nonZeroCounts(row.disciplines_without_standing);
      const planned = {
        total: row.planned.total,
        ll63: row.planned.ll63,
        ll1_mwbe: row.planned.ll1_mwbe,
      };
      let awardsSummary = null;
      if (awardsAvailable && row.awards_24m) {
        if (row.awards_24m.count > 0) totalAwardsAgencies += 1;
        const nonZeroDisciplines = {};
        for (const discipline of DISCIPLINES) {
          const entry = row.awards_24m.by_discipline[discipline];
          if (entry.count > 0) nonZeroDisciplines[discipline] = entry;
        }
        const byCategory = sortedObject(Object.fromEntries(row.awards_24m.by_category.entries()));
        awardsSummary = {
          count: row.awards_24m.count,
          amount_dollars: row.awards_24m.amount_dollars,
          by_discipline: sortedObject(nonZeroDisciplines),
          ...(row.awards_24m.notices_with_category > 0
            ? { notices_with_category: row.awards_24m.notices_with_category, by_category: byCategory }
            : {}),
        };
      }
      totals.agencies += 1;
      totals.open_cr += row.open_cr;
      if (passportAvailable) totals.open_pp += row.open_pp;
      totals.open_total += openTotal;
      totals.open_standing_cr += row.open_standing_cr;
      if (passportAvailable) totals.open_standing_pp += row.open_standing_pp;
      totals.open_standing_total += openStandingTotal;
      totals.open_closing_cr += openClosingCr;
      if (passportAvailable) totals.open_closing_pp += openClosingPp;
      totals.open_closing_total += openClosingTotal;
      for (const discipline of DISCIPLINES) {
        totals.disciplines[discipline] += row.disciplines[discipline];
        totals.disciplines_standing[discipline] += row.disciplines_standing[discipline];
        totals.disciplines_without_standing[discipline] += row.disciplines_without_standing[discipline];
      }
      totals.planned_fy27.total += planned.total;
      totals.planned_fy27.ll63 += planned.ll63;
      totals.planned_fy27.ll1_mwbe += planned.ll1_mwbe;
      if (row.notices_24m != null) {
        totals.notices_24m += row.notices_24m;
        totals.history_agencies += 1;
      }
      if (openTotal > 0) totals.agencies_with_open += 1;
      if (openClosingTotal > 0) totals.agencies_with_open_without_standing += 1;
      if (planned.total > 0) totals.agencies_with_planned += 1;
      const smallMarker = smallPurchasesAvailable ? smallPurchasesByAgency.get(row.id) || null : null;
      if (smallMarker) {
        smallMatchedAgencies += 1;
        smallMatchedContracts += smallMarker.contracts;
        smallMatchedCount += smallMarker.count;
        for (const [label, n] of Object.entries(smallMarker.by_method || {})) {
          if (Object.hasOwn(smallMatchedByMethod, label)) smallMatchedByMethod[label] += n;
        }
      }
      return {
        agency_id: row.id,
        name: label,
        aliases,
        open_cr: row.open_cr,
        open_pp: openPp,
        open_total: openTotal,
        open_standing_cr: row.open_standing_cr,
        open_standing_pp: openStandingPp,
        open_standing_total: openStandingTotal,
        open_closing_cr: openClosingCr,
        open_closing_pp: openClosingPp,
        open_closing_total: openClosingTotal,
        disciplines,
        ...(openStandingTotal > 0 ? { disciplines_standing: disciplinesStanding } : {}),
        ...(openClosingTotal > 0 ? { disciplines_without_standing: disciplinesWithoutStanding } : {}),
        planned_fy27: planned,
        notices_24m: row.notices_24m,
        median_window_days: row.median_window_days,
        pay_median_days: row.pay_median_days,
        pay_state: row.pay_state,
        pay_n: row.pay_n,
        pay_median_n: row.pay_median_n,
        awards_24m: awardsSummary,
        ...(smallMarker ? { small_purchases: smallMarker } : {}),
      };
    });

  totals.disciplines = sortedObject(totals.disciplines);
  totals.disciplines_standing = sortedObject(totals.disciplines_standing);
  totals.disciplines_without_standing = sortedObject(totals.disciplines_without_standing);
  totals.planned_fy27 = {
    total: totals.planned_fy27.total,
    ll63: totals.planned_fy27.ll63,
    ll1_mwbe: totals.planned_fy27.ll1_mwbe,
  };
  if (awardsAvailable) {
    totals.awards_24m = {
      amount_basis: AWARD_HISTORY_AMOUNT_BASIS,
      amount_label: AWARD_HISTORY_AMOUNT_LABEL,
      count: totalAwardsCount,
      amount_dollars: totalAwardsDollars,
      agencies: totalAwardsAgencies,
      notices_with_amount: totalAwardsWithAmount,
      notices_with_category: totalAwardsWithCategory,
      by_discipline: sortedObject(totalAwardsByDiscipline),
      by_category: sortedObject(Object.fromEntries(totalAwardsByCategory.entries())),
    };
  }
  if (smallPurchasesAvailable) {
    totals.small_purchases = {
      ...smallPurchases.totals,
      contracts: smallMatchedContracts,
      count: smallMatchedCount,
      share: smallMatchedContracts ? Math.round((smallMatchedCount / smallMatchedContracts) * 10000) / 10000 : 0,
      agencies: smallMatchedAgencies,
      by_method: sortedObject(smallMatchedByMethod),
    };
  }

  const passportMeta = passportDiscovery && !Array.isArray(passportDiscovery) ? passportDiscovery : null;
  const passportObservedAt = instantOf(passportMeta?.source?.ingested_at || passportMeta?.observed_at || passportMeta?.as_of);
  const payGeneratedAt = instantOf(firstPaymentTiming?.generated_at || firstPaymentTiming?.snapshot_date);
  const derivedGeneratedAt = maxInstant([
    generatedAt,
    openSolicitations.generated_at,
    planIndex.source_manifest?.generated_at,
    agencyHistory.generated_at,
    payGeneratedAt,
    passportObservedAt,
    awardsGeneratedAt,
  ]);
  if (!derivedGeneratedAt) throw new Error("agency demand hierarchy requires a dated input");
  const asOf = derivedGeneratedAt.slice(0, 10);

  const sourceMeta = {
    open_city_record: {
      path: "site/data/money_open_solicitations.json",
      schema: openSolicitations.schema || null,
      as_of: validDay(openSolicitations.open_as_of) || asOf,
      generated_at: instantOf(openSolicitations.generated_at),
      count: openSolicitations.notices.length,
      state: "available",
    },
    open_passport: {
      source_system: "passport_public_rfx",
      discovery_route: "/passport-discovery",
      schema: passportMeta?.schema || null,
      state: passportAvailable ? "available" : "unavailable",
      as_of: passportObservedAt ? passportObservedAt.slice(0, 10) : null,
      observed_at: passportObservedAt,
      count: passportAvailable ? passportList.length : null,
      accepted: passportCounts?.accepted ?? null,
      rejected: passportCounts?.rejected ?? null,
      coverage: passportMeta?.coverage
        ? sortedObject({
            status: passportMeta.coverage.status ?? null,
            confirmed_open: passportMeta.coverage.confirmed_open ?? null,
            information_requests: passportMeta.coverage.information_requests ?? null,
            competitive_solicitations: passportMeta.coverage.competitive_solicitations ?? null,
          })
        : null,
    },
    planned_fy27: {
      path: "site/data/procurement_plan_index.json",
      schema: planIndex.schema || null,
      fiscal_year: planIndex.fiscal_year ?? null,
      generated_at: instantOf(planIndex.source_manifest?.generated_at),
      rows: planIndex.totals?.rows_listable ?? null,
      state: "available",
    },
    history_24m: {
      path: "site/data/agency_procurement_history_by_agency.json",
      schema: agencyHistory.schema || null,
      as_of: validDay(agencyHistory.as_of) || asOf,
      generated_at: instantOf(agencyHistory.generated_at),
      window: agencyHistory.window || null,
      agencies: agencyHistory.agencies.length,
      state: "available",
    },
    pay_speed: {
      path: "site/data/analytics_first_payment_timing.json",
      schema: firstPaymentTiming?.schema || null,
      state: payAvailable ? "available" : "unavailable",
      generated_at: payGeneratedAt,
      snapshot_date: firstPaymentTiming?.snapshot_date || null,
      payment_years: firstPaymentTiming?.payment_years || null,
      agencies: payAvailable ? payAgencies.length : null,
      excluded_agency_labels: payAvailable ? [...new Set(payExcluded)].sort() : [],
    },
    awards_24m: {
      path: "site/data/ocp_awards_warehouse_lookup.json",
      schema: (!Array.isArray(awardNotices) && (awardNotices?.table_name || awardNotices?.schema)) || null,
      state: awardsAvailable ? "available" : "unavailable",
      as_of: awardsAsOf,
      generated_at: awardsGeneratedAt,
      window: awardsWindow,
      count: awardsAvailable ? totalAwardsCount : null,
      agencies: awardsAvailable ? totalAwardsAgencies : null,
      amount_basis: AWARD_HISTORY_AMOUNT_BASIS,
      amount_label: AWARD_HISTORY_AMOUNT_LABEL,
    },
    ...(smallPurchases
      ? {
          small_purchases: smallPurchasesAvailable
            ? {
                ...smallPurchases.source,
                contracts: smallMatchedContracts,
                small_purchases: smallMatchedCount,
                agencies: smallMatchedAgencies,
              }
            : smallPurchases.source,
        }
      : {}),
  };

  const payload = {
    schema: AGENCY_DEMAND_HIERARCHY_SCHEMA,
    schema_version: 1,
    delivery_tier: "inline-at-build",
    rule_version: AGENCY_DEMAND_HIERARCHY_RULE_VERSION,
    generated_at: derivedGeneratedAt,
    as_of: asOf,
    discipline_names: [...DISCIPLINES],
    standing_list_rule: STANDING_LIST_RULE,
    ...(smallPurchases?.rule ? { small_purchase_rule: smallPurchases.rule } : {}),
    normalization: {
      reviewed_plan_aliases: sortedObject(REVIEWED_PLAN_CODE_ALIASES),
      plan_code_to_agency: sortedObject(
        Object.fromEntries(
          planIndex.agencies
            .filter((agency) => agency.agency_id)
            .map((agency) => [agency.agency_code, agency.agency_id])
            .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
        ),
      ),
    },
    sources: sourceMeta,
    totals,
    open_rows: openRows,
    agencies,
  };
  validateAgencyDemandHierarchy(payload);
  return payload;
}

export function serializeAgencyDemandHierarchy(payload) {
  return `${JSON.stringify(payload)}\n`;
}

export function validateAgencyDemandHierarchy(payload) {
  const errors = [];
  if (!payload || typeof payload !== "object") throw new Error("agency demand hierarchy must be an object");
  if (payload.schema !== AGENCY_DEMAND_HIERARCHY_SCHEMA) errors.push("schema");
  if (payload.schema_version !== 1) errors.push("schema_version");
  if (!validDay(payload.as_of)) errors.push("as_of");
  if (!instantOf(payload.generated_at)) errors.push("generated_at");
  if (!Array.isArray(payload.discipline_names) || payload.discipline_names.length !== DISCIPLINES.length) {
    errors.push("discipline_names");
  } else {
    for (const discipline of DISCIPLINES) {
      if (!payload.discipline_names.includes(discipline)) errors.push(`discipline_names:${discipline}`);
    }
  }
  if (!Array.isArray(payload.agencies)) errors.push("agencies");
  const ids = new Set();
  const totalDisciplines = Object.fromEntries(DISCIPLINES.map((discipline) => [discipline, 0]));
  let openCr = 0;
  let openPp = 0;
  let openTotal = 0;
  let plannedTotal = 0;
  let plannedLl63 = 0;
  let plannedLl1 = 0;
  for (const agency of payload.agencies || []) {
    if (!agency || typeof agency.agency_id !== "string" || !agency.agency_id) {
      errors.push("agency_id");
      continue;
    }
    if (ids.has(agency.agency_id)) errors.push(`duplicate_agency:${agency.agency_id}`);
    ids.add(agency.agency_id);
    if (!agency.name) errors.push(`name:${agency.agency_id}`);
    if (!Array.isArray(agency.aliases) || !agency.aliases.length) errors.push(`aliases:${agency.agency_id}`);
    for (const field of ["open_cr", "open_total"]) {
      if (!Number.isInteger(agency[field]) || agency[field] < 0) errors.push(`${field}:${agency.agency_id}`);
    }
    if (agency.open_pp !== null && (!Number.isInteger(agency.open_pp) || agency.open_pp < 0)) {
      errors.push(`open_pp:${agency.agency_id}`);
    }
    const disciplines = agency.disciplines || {};
    let disciplineSum = 0;
    for (const discipline of DISCIPLINES) {
      if (!Number.isInteger(disciplines[discipline]) || disciplines[discipline] < 0) {
        errors.push(`discipline:${agency.agency_id}:${discipline}`);
      } else {
        disciplineSum += disciplines[discipline];
        totalDisciplines[discipline] += disciplines[discipline];
      }
    }
    if (Object.keys(disciplines).length !== DISCIPLINES.length) errors.push(`discipline_keys:${agency.agency_id}`);
    if (agency.open_total !== agency.open_cr + (agency.open_pp ?? 0)) errors.push(`open_total:${agency.agency_id}`);
    if (agency.open_total !== disciplineSum) errors.push(`open_disciplines:${agency.agency_id}`);
    const planned = agency.planned_fy27;
    if (!planned || !Number.isInteger(planned.total) || !Number.isInteger(planned.ll63) || !Number.isInteger(planned.ll1_mwbe)) {
      errors.push(`planned_fy27:${agency.agency_id}`);
    } else {
      if (planned.total !== planned.ll63 + planned.ll1_mwbe) errors.push(`planned_sum:${agency.agency_id}`);
      plannedTotal += planned.total;
      plannedLl63 += planned.ll63;
      plannedLl1 += planned.ll1_mwbe;
    }
    if (agency.notices_24m !== null && (!Number.isInteger(agency.notices_24m) || agency.notices_24m < 0)) {
      errors.push(`notices_24m:${agency.agency_id}`);
    }
    if (agency.median_window_days !== null && typeof agency.median_window_days !== "number") {
      errors.push(`median_window_days:${agency.agency_id}`);
    }
    if (agency.pay_median_days !== null && typeof agency.pay_median_days !== "number") {
      errors.push(`pay_median_days:${agency.agency_id}`);
    }
    if (typeof agency.pay_state !== "string" || !agency.pay_state) errors.push(`pay_state:${agency.agency_id}`);
    if (agency.pay_n !== null && (!Number.isInteger(agency.pay_n) || agency.pay_n < 0)) errors.push(`pay_n:${agency.agency_id}`);
    openCr += agency.open_cr || 0;
    if (Number.isInteger(agency.open_pp)) openPp += agency.open_pp;
    openTotal += agency.open_total || 0;
  }
  const totals = payload.totals || {};
  if (totals.agencies !== (payload.agencies || []).length) errors.push("totals.agencies");
  if (totals.open_cr !== openCr) errors.push("totals.open_cr");
  if (totals.open_pp !== null && totals.open_pp !== openPp) errors.push("totals.open_pp");
  if (totals.open_total !== openTotal) errors.push("totals.open_total");
  let totalDisciplineSum = 0;
  for (const discipline of DISCIPLINES) {
    if (totals.disciplines?.[discipline] !== totalDisciplines[discipline]) {
      errors.push(`totals.discipline:${discipline}`);
    }
    totalDisciplineSum += totalDisciplines[discipline];
  }
  if (totals.open_total !== totalDisciplineSum) errors.push("totals.open_disciplines");
  if (totals.planned_fy27?.total !== plannedTotal) errors.push("totals.planned_fy27.total");
  if (totals.planned_fy27?.ll63 !== plannedLl63) errors.push("totals.planned_fy27.ll63");
  if (totals.planned_fy27?.ll1_mwbe !== plannedLl1) errors.push("totals.planned_fy27.ll1_mwbe");
  if (totals.planned_fy27?.total !== plannedLl63 + plannedLl1) errors.push("totals.planned_fy27.sum");
  const bytes = Buffer.byteLength(serializeAgencyDemandHierarchy(payload), "utf8");
  if (bytes > AGENCY_DEMAND_HIERARCHY_MAX_BYTES) errors.push(`bytes:${bytes}`);
  if (errors.length) throw new Error(`invalid agency demand hierarchy: ${errors.join(", ")}`);
  return true;
}
