/**
 * Client-side notice document route and subject-link projection.
 * Kept outside /wincitywork/assets/application-runtime/chunks/chunk-routing-XX2XLZGG.mjs so the route module stays under the short-context
 * working bar while still projecting accepted procurement subjects.
 */

import {
  NOTICE_PROCUREMENT_SUBJECTS_LOOKUP_PATH,
  projectNoticeSubjectLinks,
  renderNoticeSubjectLinksHtml,
} from "./notice_subject_projection.mjs";
import { noticeDisplayTitle } from "./display_title.mjs";
import { renderNoticeBitemporalHistory } from "./civic_time_ledger.mjs";
import { noticeProcurementChain, renderNoticeLandSpine, renderNoticeMeetingOutcomes } from "./notice_lens_sections.mjs";
import { officialSourceLink } from "./affordance_grammar.mjs";
import { noticeDocumentUrl } from "./notice_permalink.mjs";
import { resolveAgencyIdentity } from "./agency_identity.mjs";
import { renderNoticeClientActionRegions } from "./research_discovery.mjs";
import {
  noticeContextReady,
  noticeContextTimingMark,
  noticeContextTimingMeasure,
  noticePrimaryOutcomeFromEdge,
  noticePrimaryOwnerNow,
  noticePrimaryReady,
  noticePrimaryTimingMark,
  runtimeRumSemanticMilestones,
} from "./rum_static_record_instrumentation.mjs";
import {
  projectContextHtmlOwnedByNotice,
  resolveNoticeProjectContextHtml,
} from "./procurement_project_context.mjs";
import { cityRecordRequestUrl } from "./city_record_id.mjs";
import "./cite_or_reproduce_client.mjs";
import { noticeDeadline } from "./notice_reader_presentation.mjs";
import {
  noticeHeading,
  renderNoticeCiteRow,
  renderNoticeFootHtml,
  renderNoticeHeadHtml,
  renderNoticeReferenceRowHtml,
} from "./notice_reader_head.mjs";
import { noticeConnectedRecordsHtml } from "./connected_records_section.mjs";

function plainEscape(value){
  return String(value ?? "").replace(/[<>&"']/g, (char)=>({"<":"&lt;",">":"&gt;","&":"&amp;",'"':"&quot;","'":"&#39;"}[char]));
}

/**
 * The head and the reference row of the browser notice route, composed by the
 * same functions as the edge document so the order and words match.
 */
export function renderClientNoticeReaderParts(row, {
  now = null,
  translate = globalThis.t,
  translateSection = globalThis.tSection,
  escape = plainEscape,
  titleHtml = null,
  titleTag = "h2",
  afterTitleHtml = "",
  bridgeOptions = {},
} = {}){
  const id = String(row?.request_id || "");
  const heading = noticeHeading(row, id);
  const section = row?.section_name ? (typeof translateSection === "function" ? translateSection(row.section_name) : row.section_name) : "";
  const kind = row?.type_of_notice_description || section || "Public record";
  const kindLine = `${escape(kind)}${section && section !== kind ? ` · ${escape(section)}` : ""}`;
  const sourceHref = cityRecordRequestUrl(id) || `https://a856-cityrecord.nyc.gov/RequestDetail/${encodeURIComponent(id)}`;
  return {
    heading,
    head: renderNoticeHeadHtml({
      row,
      id,
      kindLine,
      titleHtml: titleHtml ?? escape(heading.title),
      titleTag,
      titleAttrs: heading.raw_title && heading.raw_title !== heading.title ? ` data-raw-title="${escape(heading.raw_title)}"` : "",
      deadline: noticeDeadline(row?.due_date, now),
      sourceHref,
      bridgeOptions,
      translate,
      escape,
      afterTitleHtml,
    }),
    references: renderNoticeReferenceRowHtml({ row, id, reference: heading.reference, translate, escape }),
  };
}

function noticeLink(id) {
  const currentLanguageURL = globalThis.currentLanguageURL || ((href) => href);
  return currentLanguageURL(noticeDocumentUrl(id, location.origin));
}

let attachmentLookupPromise=null;
let projectContextMaterializationPromise=null;

function loadProjectContextMaterialization(){
  if(!projectContextMaterializationPromise){
    projectContextMaterializationPromise=import("./data/procurement_project_context.json", {
      with: { type: "json" },
    }).then((module)=>module.default).catch(()=>null);
  }
  return projectContextMaterializationPromise;
}

function cssEscapeAttr(value){
  if(typeof CSS!=="undefined" && typeof CSS.escape==="function") return CSS.escape(String(value));
  // Notice request ids are digits; keep a conservative fallback for Node tests.
  return String(value).replace(/[^a-zA-Z0-9_-]/g, (char)=>`\\${char}`);
}

/**
 * Capture the edge-rendered wider-project section only when it belongs to the
 * notice about to render. A previous notice's section is never reused by
 * accident of still being in the DOM.
 */
export function captureOwnedProjectContextFirstPaint(box, noticeId){
  if(!box||!noticeId) return "";
  const edgeNotice=box.querySelector(`[data-edge-rendered][data-notice-id="${cssEscapeAttr(noticeId)}"]`);
  if(!edgeNotice) return "";
  const section=edgeNotice.querySelector('[data-project-context="1"]');
  if(!section) return "";
  const html=section.outerHTML||"";
  if(!projectContextHtmlOwnedByNotice(html, noticeId)) return "";
  return html;
}

async function mountNoticeProjectContext(element, { requestId, firstPaintHtml, officialNotice } = {}){
  if(!element||!requestId) return;
  let materialization=null;
  let materializationFailed=false;
  const ownedFirstPaint=projectContextHtmlOwnedByNotice(firstPaintHtml, requestId) ? firstPaintHtml : "";
  if(ownedFirstPaint){
    element.innerHTML=ownedFirstPaint;
  }else{
    element.innerHTML="";
  }
  if(!ownedFirstPaint){
    try{
      materialization=await loadProjectContextMaterialization();
      if(!materialization) materializationFailed=true;
    }catch(_error){
      materializationFailed=true;
      materialization=null;
    }
  }
  const html=resolveNoticeProjectContextHtml({
    requestId,
    firstPaintHtml: ownedFirstPaint,
    materialization,
    officialNotice,
    materializationFailed,
    headingId: "notice-project-context-heading",
  });
  // Retain already-served owned markup when an optional load fails; otherwise
  // write the composed result ("" when there is no accepted relation).
  if(materializationFailed && ownedFirstPaint){
    element.innerHTML=ownedFirstPaint;
    return;
  }
  element.innerHTML=html;
}
function noticeAttachmentFallbacks(notice){
  const raw=notice?.document_links;
  const values=[];
  const visit=value=>{
    if(!value)return;
    if(Array.isArray(value)){value.forEach(visit);return;}
    if(typeof value==="object"){visit(value.url||value.href||value.link);return;}
    const text=String(value).trim();
    if(!text)return;
    try{const parsed=JSON.parse(text);if(parsed!==text){visit(parsed);return;}}catch(e){}
    text.replace(/&amp;/gi,"&").split(/\s*[,|]\s*(?=https?:\/\/)/).forEach(item=>values.push(item));
  };
  visit(raw);
  const seen=new Set();
  return values.map(value=>{
    try{
      const url=new URL(value);
      const documentId=url.searchParams.get("documentId")||url.searchParams.get("DocumentID")||url.searchParams.get("documentid");
      if(url.protocol!=="https:"||url.hostname!=="a856-cityrecord.nyc.gov"||!/^\/Search\/GetFile$/i.test(url.pathname)||!documentId||seen.has(documentId))return null;
      seen.add(documentId);
      return {request_id:String(notice?.request_id||""),document_id:documentId,title:null,url:url.href,content_type:null,bytes:null,source:"dataset"};
    }catch(e){return null;}
  }).filter(Boolean);
}
async function noticeAttachmentMetadata(id, notice=null){
  try{
    const response=await workerFetch("/attachment-metadata?id="+encodeURIComponent(id),null,4000);
    if(response.ok){
      const data=await response.json();
      if(Array.isArray(data.attachments) && data.attachments.length) return data;
    }
  }catch(e){}
  if(!attachmentLookupPromise){
    attachmentLookupPromise=fetch("data/attachment_metadata_lookup.json")
      .then(response=>response.ok?response.json():null).catch(()=>null);
  }
  const lookup=await attachmentLookupPromise;
  const attachments=lookup && Array.isArray(lookup.notices?.[String(id)])?lookup.notices[String(id)]:[];
  if(attachments.length) return {request_id:String(id),n_attachments:attachments.length,attachments};
  const fallback=noticeAttachmentFallbacks(notice);
  if(fallback.length) return {request_id:String(id),n_attachments:fallback.length,attachments:fallback};
  return {request_id:String(id),n_attachments:attachments.length,attachments};
}
export async function showNotice(id, watch){
  noticeContextTimingMark("route-start");
  showTab("notice");
  const box = $("#noticeview");
  const safeId = String(id).replace(/[<>&]/g,"");
  const edgeNotice=box.querySelector(`[data-edge-rendered][data-notice-id="${CSS.escape(String(id))}"]`);
  const edgePrimaryState=noticePrimaryOutcomeFromEdge(edgeNotice?.dataset.edgeRendered);
  if(edgePrimaryState){
    // Read the owner clock at the boundary itself so content_ready_ms stays the
    // owner's timing even when the production reporter installs later.
    const edgePrimaryAt=noticePrimaryOwnerNow();
    noticePrimaryTimingMark("edge-primary-ready");
    noticePrimaryReady(runtimeRumSemanticMilestones(),{resultState:edgePrimaryState},edgePrimaryAt);
  }
  // The edge-rendered body is the primary interaction boundary. Optional route
  // modules and the client read/enrichment path may start after that boundary,
  // but must not delay its semantic readiness measurement.
  noticePrimaryTimingMark("deferred-owners-start");
  const optionalRouteModules = Promise.allSettled([
    globalThis.ensureMoneyHistory?.(),
    globalThis.ensureRules?.(),
  ]);
  const meetingFirstPaint=box.querySelector("[data-meeting-outcomes-first-paint]")?.outerHTML||"";
  // Identity-bound: only the edge body for this notice may contribute project context.
  const projectContextFirstPaint=captureOwnedProjectContextFirstPaint(box, id);
  if(!edgeNotice) box.innerHTML = `<div class="empty"><span class="loading"></span> ${t("fetching_notice_id",{id:safeId})}</div>`;
  let r = null;
  let attachmentDataPromise = Promise.resolve(null);
  try{
    noticeContextTimingMark("notice-read-start");
    const noticeRowsPromise = import("./notice-read.mjs").then(m=>m.read(id));
    const rows = await noticeRowsPromise;
    r = rows[0];
    noticeContextTimingMark("notice-read-end");
    // Attachment metadata is optional context. Start it after the primary row is
    // available, but do not await it before the first useful body or context state.
    noticeContextTimingMark("attachment-start");
    attachmentDataPromise = noticeAttachmentMetadata(id,r)
      .then(data=>{
        noticeContextTimingMark("attachment-end");
        noticeContextTimingMeasure("attachment");
        return data;
      })
      .catch(()=>{
        noticeContextTimingMark("attachment-end");
        noticeContextTimingMeasure("attachment");
        return null;
      });
  }catch(e){}
  if(!r){
    globalThis.lastNoticeContext = null;
    if(edgeNotice){
      noticeContextReady(runtimeRumSemanticMilestones(),{resultState:"unavailable"});
      applyActiveHistoryRouteScroll();
      if(typeof syncAlertsEntryHrefs === "function") Promise.resolve(syncAlertsEntryHrefs()).catch(()=>{});
      return;
    }
    const cityRecordUrl = cityRecordRequestUrl(id);
    const cityRecordAction = cityRecordUrl
      ? ` · ${officialSourceLink({ href: cityRecordUrl, label: t("try_city_record"), escape: taskEsc })}`
      : "";
    box.innerHTML = `<div class="empty">${t("notice_not_found_html",{id:safeId})} <br><br>${routeBackHTML("#money")}${cityRecordAction}</div>`;
    noticePrimaryTimingMark("client-unavailable-terminal");
    noticePrimaryReady(runtimeRumSemanticMilestones(),{resultState:"unavailable"},noticePrimaryOwnerNow());
    noticeContextReady(runtimeRumSemanticMilestones(),{resultState:"unavailable"});
    applyActiveHistoryRouteScroll();
    if(typeof syncAlertsEntryHrefs === "function") Promise.resolve(syncAlertsEntryHrefs()).catch(()=>{});
    return;
  }
  // Header "Want email updates?" and Watch CTAs read this for notice-scoped #alerts entry.
  globalThis.lastNoticeContext = { row: r };
  if(typeof syncAlertsEntryHrefs === "function") Promise.resolve(syncAlertsEntryHrefs()).catch(()=>{});
  // Action-row helpers are published by their owning app modules. Ensure they are
  // present before composing More tools so a cold notice boot cannot throw.
  if (typeof globalThis.qrButtonHTML !== "function") {
    await import("/wincitywork/assets/application-runtime/chunks/search-share-HES2CS4Q.mjs");
  }
  if (typeof globalThis.pinBtn !== "function") {
    await import("/wincitywork/assets/application-runtime/chunks/workspace-PBPHJBWH.mjs");
  }
  const link = noticeLink(r.request_id);
  const scope = cleanText(r.additional_description_1);
  const title = noticeHeading(r, r.request_id).title || noticeDisplayTitle(r);
  const ev = watch ? matchEvidence(title, matchText(r), watch.filter.keywords||[], null, matchAttachmentText(r)) : null;
  const titleInner = (ev && ev.field==="title")
    ? `${plainEscape(title.slice(0,ev.index))}<mark>${plainEscape(title.slice(ev.index, ev.index+ev.term.length))}</mark>${plainEscape(title.slice(ev.index+ev.term.length))}`
    : plainEscape(title);
  const watchChips = watch ? watchChipsFor(watch.lens, watch.filter) : [];
  const initialActionsForGlance = window.CrolActions
    ? CrolActions.compileActionRail(noticeActionMatter(r), { today: todayISO() })
    : [];
  const initialActionRail = window.CrolActions ? actionRailHTML(initialActionsForGlance) : "";
  const primaryFactCoverage = {
    ...(typeof actionRailGuideCoverage === "function"
      ? actionRailGuideCoverage(initialActionsForGlance)
      : {}),
    agency: r.agency_name || null,
    vendor: r.vendor_name || null,
  };
  const readerParts = renderClientNoticeReaderParts(r, {
    now: new Date(), // determinism-lint: allow clock the browser route reads today once to state the deadline, like the edge boundary.
    titleHtml: titleInner,
    afterTitleHtml: `${digEvidenceHTML(ev)}${watchChips.length ? `<div class="nlunderstood" role="status">${t("deeplink_watch_context_label")} ${watchChips.join(" ")}</div>` : ""}`,
  });
  const noticeFootTools = renderNoticeClientActionRegions(r, link, {
        resolveAgencyIdentity,
        // App helpers are published on globalThis by their owning modules; read
        // them explicitly so this ESM module does not throw on free bindings.
        qrButtonHTML: globalThis.qrButtonHTML,
        pinBtn: globalThis.pinBtn,
        cleanText: globalThis.cleanText,
        fdate: globalThis.fdate,
        renderCiteRow: ({ secondaryHtml, translate }) => renderNoticeCiteRow({
          row: r,
          id: r.request_id,
          title,
          sourceHref: cityRecordRequestUrl(r.request_id) || `https://a856-cityrecord.nyc.gov/RequestDetail/${encodeURIComponent(r.request_id)}`,
          secondaryHtml,
          translate,
          escape: plainEscape,
        }),
        translate: globalThis.t,
      });
  // Replace once with the shared quiet hierarchy. Named tools/enrichment regions
  // keep deferred owners from appending a second toolbar or restating primary facts.
  box.innerHTML = `<div style="max-width:880px;margin:0 auto" data-notice-id="${escUiHtml(r.request_id)}">
    <p style="margin:4px 0 12px">${routeBackHTML("#money")}</p>
    <div class="panel route-item" tabindex="-1" style="padding:22px 24px">
      ${readerParts.head}
      <div id="nactions" data-export-class="actions">${initialActionRail}</div>
      ${r.type_of_notice_description==="Solicitation"?'<div id="napply" data-export-class="actions"></div>':""}
      <div id="nplain" data-export-class="plain_summary"></div><div id="ncontext" data-export-class="notice_context"></div>
      <dl class="glance" data-notice-primary-facts="1"><dt>Agency</dt><dd lang="en" dir="ltr">${r.agency_name ? pivotA(agencyHref(r.agency_name), r.agency_name) : "—"}</dd>${r.vendor_name ? `<dt>Vendor</dt><dd lang="en" dir="ltr">${pivotA(vendorHref(r.vendor_name), cleanText(r.vendor_name))}</dd>` : ""}${r.start_date ? `<dt>Published</dt><dd lang="en" dir="ltr">${fdate(r.start_date)}</dd>` : ""}</dl>
      <div id="nglance" data-export-class="notice_context"></div>
      ${renderNoticeBitemporalHistory({ notice: r, events: r.civic_time?.events || [], state: r.civic_time?.state || "ok" })}
      <div id="nproject" data-export-class="project_context">${projectContextFirstPaint}</div>
      <div id="naddr" data-export-class="address_geography"></div><div id="nmwbe" data-export-class="mwbe_context"></div><div id="nrules" data-export-class="rule_lifecycle"></div><div id="nlifecycle" data-export-class="procurement_lifecycle"></div><div id="nregdwell" data-export-class="award_registration_dwell"></div><div id="nsuboutreach" data-export-class="sub_outreach"></div><div id="ndollars" data-export-class="dollars"></div><div id="nsubsidy" data-export-class="subsidy"></div><div id="naboaward" data-export-class="authority_award"></div><div id="ncommercial" data-export-class="commercial"></div><div id="ndisposition" data-export-class="property_disposition"></div><div id="npropertyxd" data-export-class="property_cross_domain"></div><div id="ntaxlien" data-export-class="tax_lien"></div><div id="nfranchise" data-export-class="franchise"></div><div id="nland" data-export-class="land_project"></div><div id="nmeet" data-export-class="meeting_outcomes">${meetingFirstPaint}</div><div id="nexternal" data-export-class="external_award"></div>
      ${scope?`<details class="fulltext" data-export-class="official_notice_text"${scope.length<=600?" open":""}><summary>${t("read_full_notice")}</summary><div class="scope" lang="en" dir="ltr" style="margin-top:10px">${scope.slice(0,6000)}${scope.length>6000?"…":""}</div></details>`:""}
      <div class="xlate" id="nxlate" data-export-class="unofficial_translation"></div>
      ${readerParts.references}
      <div id="nprior" data-export-class="paper_trail"></div>
      <div id="nforecast" data-export-class="agency_forecast"></div>
      <div id="nchain" data-export-class="paper_trail"></div>
      ${renderNoticeFootHtml(`${noticeConnectedRecordsHtml(r, globalThis.t)}${noticeFootTools}`)}
      <div class="note" style="margin-top:14px">${t("permalink_note_html",{link, id:r.request_id})}</div>
  </div></div>`;
  const clientPrimaryAt=noticePrimaryOwnerNow();
  noticePrimaryTimingMark("client-primary-ready");
  noticePrimaryReady(runtimeRumSemanticMilestones(),{resultState:"content"},clientPrimaryAt);
  const copyBtn = $("#ncopy");
  if (copyBtn) copyBtn.addEventListener("click", ()=>copyText(link, copyBtn));
  box.querySelectorAll("[data-notice-references] [data-object-copy]").forEach((button)=>{
    button.addEventListener("click", ()=>copyText(button.getAttribute("data-copy-url") || "", button));
  });
  bindQRShare($("#nqr"), link);
  const xlsxBtn = $("#nxlsx");
  if (xlsxBtn) xlsxBtn.addEventListener("click", async ()=>exportNoticeXlsx(r,await noticeProcurementChain(r)));
  const printBtn = $("#nprint");
  if (printBtn) printBtn.addEventListener("click", ()=>printCurrentView("notice",link));
  const contextElement=$("#ncontext");
  const attachmentHydration=attachmentDataPromise.then(attachmentData=>{
    let resolved=attachmentData;
    if(!resolved?.attachments?.length){
      const fallback=noticeAttachmentFallbacks(r);
      if(fallback.length)resolved={...(resolved||{}),request_id:String(r.request_id),n_attachments:fallback.length,attachments:fallback};
    }
    if(resolved&&Array.isArray(resolved.attachments)&&resolved.attachments.length){
      r.attachments=resolved.attachments;
      r.n_documents=Math.max(Number(r.n_documents||0),resolved.attachments.length);
      // T3: precomputed related edges from /attachment-metadata when present.
      if(resolved.related_by_attachment)r.related_by_attachment=resolved.related_by_attachment;
    }
    return resolved;
  }).then(()=>typeof hydrateNoticeAttachments==="function"
    ? hydrateNoticeAttachments(r,contextElement)
    : undefined);
  fillContext(r, contextElement, [attachmentHydration]);
  const officialProjectNoticeHref = cityRecordRequestUrl(r.request_id)
    || `https://a856-cityrecord.nyc.gov/RequestDetail/${encodeURIComponent(r.request_id)}`;
  // Wider-project context uses the same composer as the edge renderer. An owned
  // first-paint section is kept through the client rebuild; SPA navigation
  // composes from the retained materialization without publisher fetches.
  mountNoticeProjectContext($("#nproject"), {
    requestId: r.request_id,
    firstPaintHtml: projectContextFirstPaint,
    officialNotice: { href: officialProjectNoticeHref, label: "Official record" },
  }).catch(()=>{});
  // Property action identity remains progressively hydrated, but no longer gates the
  // notice body or Notice-context readiness on a cold route-module import. The
  // Solicitation response-apply block (buildApply), the context glance line
  // (glanceFor/actionRailGuideCoverage), the prior-cycle award chain
  // (priorCycleAwards), and the agency forecast teaser (agencyForecastTeaser)
  // are the same kind of cold-import dependency on money-history.mjs: on a
  // fresh landing directly on a notice URL, ensureMoneyHistory() has not
  // necessarily resolved by the time the body above is painted, so these are
  // hydrated here once ready rather than called eagerly inline.
  optionalRouteModules
    .then(()=>{
      noticeContextTimingMark("route-modules-end");
      noticePrimaryTimingMark("deferred-owners-end");
      if(typeof buildApply==="function"){
        const applyMount=$("#napply");
        if(applyMount) applyMount.innerHTML = buildApply(r,false);
      }
      if(typeof glanceFor==="function"){
        const glanceMount=$("#nglance");
        if(glanceMount) glanceMount.innerHTML = glanceFor(r, primaryFactCoverage);
      }
      if(typeof priorCycleAwards==="function") priorCycleAwards(r, $("#nprior"));
      if(typeof agencyForecastTeaser==="function") agencyForecastTeaser(r, $("#nforecast"));
      return typeof hydratePropertyActionMatter==="function" ? hydratePropertyActionMatter(r) : r;
    })
    .then(()=>{
      if(isPropertyDispositionEligible(r)&&$("#nactions"))mountNoticeActionRail($("#nactions"),r);
    })
    .catch(()=>{});
  mountNoticeActionRail($("#nactions"),r);
  if(typeof loadSolicitationMwbe === "function") loadSolicitationMwbe(r, $("#nmwbe"));
  loadRuleLifecycle(r, $("#nrules"));
  loadLifecycle(r, $("#nlifecycle"), $("#ndollars"), $("#nactions"), $("#nsuboutreach"));
  if(typeof loadAwardRegistrationDwell === "function"){
    loadAwardRegistrationDwell(r, $("#nregdwell"));
  }
  loadSubsidyLifecycle(r, $("#nsubsidy"));
  import("/wincitywork/assets/application-runtime/chunks/authority-award-TQBO3X4S.mjs").then(()=>loadAboAuthorityAward(r,$("#naboaward"))).then((released)=>{
    if(!released) externalAwardForNotice(r, $("#nexternal"));
  }).catch(()=>externalAwardForNotice(r, $("#nexternal")));
  Promise.allSettled([
    typeof loadPropertyPlainSummary === "function"
      ? loadPropertyPlainSummary(r, $("#nplain"))
      : Promise.resolve(),
    typeof loadPropertyCommercialDetail === "function"
      ? loadPropertyCommercialDetail(r, $("#ncommercial"))
      : Promise.resolve(),
    loadPropertyDispositionSpine(r, $("#ndisposition")),
    fillAddressLinks(r, $("#naddr")),
    loadPropertyCrossDomain(r, $("#npropertyxd")),
  ]).then(()=>{
    // Re-mount action rail once BBL / disposition stage / commercial bid steps are stamped.
    if(isPropertyDispositionEligible(r) && $("#nactions")) mountNoticeActionRail($("#nactions"), r);
    loadTaxLienForNotice(r,$("#ntaxlien"));
  });
  loadFranchiseConcessionSpine(r, $("#nfranchise"));
  renderNoticeLandSpine(r, $("#nland"));
  renderNoticeMeetingOutcomes(r, $("#nmeet"), workerFetch);
  mountUnofficialTranslation($("#nxlate"), r);
  if(usablePin(r.pin)){ noticeProcurementChain(r).then(chain=>{ if(chain.length>1) paintPaperTrail($("#nchain"), r, chain); }).catch(()=>{}); }
  focusItemRouteTarget(box.querySelector(".route-item"));
  applyActiveHistoryRouteScroll();
}


/** Load the reverse lookup and render subject continuation links for one notice row. */
export async function renderNoticeSubjectLinksForRow(row, { escape } = {}) {
  let subjectsLookup = null;
  try {
    const response = await fetch(NOTICE_PROCUREMENT_SUBJECTS_LOOKUP_PATH);
    subjectsLookup = response.ok ? await response.json() : null;
  } catch (_error) {
    subjectsLookup = null;
  }
  const projection = projectNoticeSubjectLinks(row || {}, { subjectsLookup });
  return renderNoticeSubjectLinksHtml(projection.subjects || [], { escape });
}
