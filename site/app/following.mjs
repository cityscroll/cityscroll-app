import { installFilterChipNavigation } from "../affordance_grammar.mjs";
import { signupTurnstileToken } from "../signup_turnstile.mjs";
import {
  buildFollowingGraphContext,
  composeWatchRuleSentence,
  followingWatchIdentityHtml,
  followingCadenceLabel,
  EVENINGS_WEEKENDS_AVAILABILITY,
  requestedFollowingTab,
} from "../following_view.mjs";
import {
  consumeFollowingDefaultWatchReceipt,
} from "../following_default_watch_receipt.mjs";
import {
  followingManagementUrl,
  followingPersonalIslandHtml,
  followingPersonalUiState,
  followingUrlForTab,
} from "../following_personal_state.mjs";
import { communityBoardIdFromSelection } from "../community_board_watch.mjs";
import {
  parseTextQueryControlParams,
  previewGenerationMatches,
  TEXT_QUERY_UI,
  watchFilterFromTextQueryControls,
} from "../watch_text_query_ui.mjs";
import { validateMinRemainingDays } from "../money_watch_min_remaining_days.mjs";
import { runtimeRumSemanticMilestones } from "../rum_static_record_instrumentation.mjs";
import {
  createFollowingRumInstrumentation,
  followingPersonalOutcomeFromHost,
} from "../rum_stateful_instrumentation.mjs";

const root = document.querySelector("[data-following-root]");
const msg = (name) => name === "msgSubmitReady" && window.t ? window.t("following_subscribed") : root?.dataset[name] || "";
const followingRum = createFollowingRumInstrumentation({
  rum: runtimeRumSemanticMilestones(),
});

function esc(value) {
  return String(value ?? "").replace(/[<>&"']/g, (char) => ({
    "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;",
  }[char]));
}

function canonical(value) {
  if (Array.isArray(value)) {
    const rows = value.map(canonical).filter((item) => item !== undefined);
    return rows.length ? rows : undefined;
  }
  if (value && typeof value === "object") {
    const entries = Object.keys(value)
      .sort()
      .map((key) => [key, canonical(value[key])])
      .filter(([, item]) => item !== undefined);
    return entries.length ? Object.fromEntries(entries) : undefined;
  }
  if (value === null || value === undefined || value === false || value === "") return undefined;
  return value;
}

function receiptWatchKey(watch = {}) {
  const lens = String(watch.lens || "money").trim();
  let filter;
  try {
    filter = JSON.parse(JSON.stringify(watch.filter || {}));
  } catch {
    filter = {};
  }
  return JSON.stringify({
    lens,
    filter: canonical(filter || {}),
    freq: watch.freq === "weekly" ? "weekly" : "daily",
  });
}

function hasExactWatch(host, watch) {
  const key = receiptWatchKey(watch);
  if (!host) return false;
  const cards = host.getElementsByTagName("article");
  for (const row of cards) {
    if (!row?.dataset) continue;
    if (!row.dataset.watchKey) continue;
    const candidate = {
      lens: row.dataset.watchLens,
      filter: parseWatchFilter(row.dataset.watchFilter || "{}"),
      freq: row.dataset.watchFreq,
    };
    if (receiptWatchKey(candidate) === key) return true;
  }
  return false;
}

function parseWatchFilter(raw) {
  try {
    return typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return {};
  }
}

function renderDefaultWatchReceiptCard(watch, createHref) {
  const context = buildFollowingGraphContext({
    lens: watch.lens,
    filter: watch.filter,
    freq: watch.freq,
    frequency: watch.freq,
  }, { backToEntity: true });
  if (!context) return "";
  const identity = followingWatchIdentityHtml(context, { headingTag: "h3" });
  const note = window.t?.("quiz_no_account") || "";
  return `<article class="following-watch" data-watch-key="${esc(watch.watch_id)}" data-watch-lens="${esc(watch.lens)}" data-watch-filter='${esc(JSON.stringify(watch.filter || {}))}' data-watch-freq="${esc(watch.freq)}" data-following-default-watch-receipt>
    <p class="following-watch-note">${esc(note)}</p>
    ${identity}
    <p class="following-personal-recovery"><a href="${esc(createHref)}" data-following-create-recovery>${esc(window.t?.("following_default_choose_another_watch") || "")}</a></p>
  </article>`;
}

function consumeDefaultWatchReceiptIntoPersonal() {
  const consumed = consumeFollowingDefaultWatchReceipt();
  if (!consumed?.ok) return;
  const watch = consumed.receipt?.watch;
  if (!watch || typeof watch !== "object") return;
  const host = personalHost();
  if (!host) return;
  const createHref = followingUrlForTab(location, "create");
  const sameWatch = hasExactWatch(host, watch);
  if (sameWatch) return;
  const sessionRecognized = host.querySelector("[data-session-recognized]")?.getAttribute("data-session-recognized") === "true";
  if (!sessionRecognized && watch?.watch_id && watch?.lens && watch?.freq) {
    host.innerHTML = renderDefaultWatchReceiptCard(watch, createHref);
    stampPersonalHost("unrecognized");
  }
}

function watchKey(lens, filter) {
  return JSON.stringify({ lens, filter: canonical(filter || {}) });
}

function currentWatch() {
  const form = root?.querySelector("[data-following-subscribe-form]");
  if (!form) return null;
  try {
    return { lens: form.elements.lens.value, filter: JSON.parse(form.elements.filter.value || "{}") };
  } catch { return null; }
}

function duplicateWarning() {
  const watch = currentWatch();
  const host = root?.querySelector("[data-following-subscribe-panel]");
  if (!watch || !host) return;
  host.querySelector("[data-duplicate-warning]")?.remove();
  const key = watchKey(watch.lens, watch.filter);
  const duplicate = [...root.querySelectorAll("[data-watch-lens][data-watch-filter]")].some((row) => {
    try { return watchKey(row.dataset.watchLens, JSON.parse(row.dataset.watchFilter || "{}")) === key; }
    catch { return false; }
  });
  if (!duplicate) return;
  const note = document.createElement("p");
  note.className = "following-warning";
  note.dataset.duplicateWarning = "true";
  note.setAttribute("role", "alert");
  note.textContent = msg("msgDuplicate");
  host.prepend(note);
}

let previewSeq = 0;
let previewTimer = 0;

function availabilityFromForm(form, current) {
  if (form.elements.lens?.value !== "meetings") return null;
  const preset = form.querySelector("[data-following-availability-preset]:checked")?.value || "any";
  if (preset === "any") return null;
  if (preset === "evenings_weekends") return EVENINGS_WEEKENDS_AVAILABILITY;
  const weekdays = [...form.querySelectorAll("[data-following-availability-day]:checked")]
    .map((input) => Number(input.value))
    .filter((value) => Number.isInteger(value) && value >= 0 && value <= 6);
  if (!weekdays.length) return current?.availability || null;
  return {
    schema: EVENINGS_WEEKENDS_AVAILABILITY.schema,
    timezone: form.querySelector("[data-following-availability-timezone]")?.value || "America/New_York",
    windows: [{
      weekdays: [...new Set(weekdays)].sort((left, right) => left - right),
      start: form.querySelector("[data-following-availability-start]")?.value || null,
      end: form.querySelector("[data-following-availability-end]")?.value || null,
    }],
    unknown_start: form.querySelector("[data-following-availability-unknown]")?.value || "exclude",
  };
}

function syncAvailabilityControls(form, filter = {}) {
  const field = form?.querySelector("[data-following-availability]");
  if (!field) return filter;
  const preset = field.querySelector("[data-following-availability-preset]:checked")?.value || "any";
  const custom = field.querySelector("[data-following-availability-custom]");
  if (custom) custom.hidden = preset !== "custom";
  const availability = availabilityFromForm(form, filter);
  if (availability) filter.availability = availability;
  else delete filter.availability;
  const summary = field.querySelector("[data-following-availability-summary]");
  if (summary) {
    summary.textContent = preset === "evenings_weekends"
      ? (window.t?.("meeting_availability_evenings_summary") || "")
      : preset === "custom"
        ? (window.t?.("meeting_availability_custom_summary") || "")
        : (window.t?.("meeting_availability_any") || "");
  }
  return filter;
}

function syncMoneyLeadTimeControls(form, filter = {}) {
  const field = form?.querySelector("[data-following-lead-time]");
  const lens = form?.elements?.lens?.value || "money";
  if (!field || lens !== "money" || filter.procurement_id) {
    delete filter.minRemainingDays;
    if (field) field.hidden = true;
    return filter;
  }
  field.hidden = false;
  const raw = String(form.elements.minRemainingDays?.value || "").trim();
  if (!raw) {
    delete filter.minRemainingDays;
    return filter;
  }
  const validation = validateMinRemainingDays(raw);
  if (validation.ok && validation.present) filter.minRemainingDays = validation.value;
  else delete filter.minRemainingDays;
  return filter;
}

function readRefineFilter() {
  const form = root?.querySelector("[data-following-preview-form]");
  if (!form) return { lens: root?.dataset.followingLens || "money", filter: {}, frequency: "daily" };
  let filter = {};
  try {
    filter = JSON.parse(form.elements.filter?.value || "{}") || {};
  } catch { filter = {}; }
  const topic = form.querySelector("[data-following-sentence-topic]");
  if (topic && form.elements.lens) form.elements.lens.value = topic.value;
  const q = String(form.elements.q?.value || "").trim();
  const lens = form.elements.lens?.value || root?.dataset.followingLens || "money";
  syncAvailabilityControls(form, filter);
  const built = watchFilterFromTextQueryControls({
    lens,
    filter,
    keyword: q,
    controls: parseTextQueryControlParams(new URLSearchParams(new FormData(form))),
    structuredScope: true,
  });
  filter = built.filter;
  if (!built.usedTextQuery) {
    if (q) filter.keywords = [q];
    else delete filter.keywords;
  }
  const prevAgency = typeof filter.agency === "string" ? filter.agency.trim() : "";
  const agency = String(form.elements.agency?.value || "").trim();
  if (agency) filter.agency = agency;
  else delete filter.agency;
  if (agency !== prevAgency && Array.isArray(filter.entity_refs_all)) {
    const kept = filter.entity_refs_all.filter((ref) => !String(ref || "").trim().startsWith("agency:"));
    if (kept.length) filter.entity_refs_all = kept;
    else delete filter.entity_refs_all;
  }
  const council = String(form.elements.council?.value || "").trim();
  if (council) filter.councilDistrict = council;
  else delete filter.councilDistrict;
  const boardBorough = String(form.elements.boardBorough?.value || "").trim();
  const boardNumber = String(form.elements.boardNumber?.value || "").trim();
  if (form.elements.lens?.value === "meetings") {
    const communityBoard = communityBoardIdFromSelection(boardBorough, boardNumber);
    if (communityBoard) filter.communityBoard = communityBoard;
    else delete filter.communityBoard;
  } else {
    delete filter.communityBoard;
  }
  const place = form.querySelector("[data-following-sentence-place]");
  const boro = String((place || form.elements.boro)?.value || "").trim();
  if (place || form.elements.boro) {
    const placeLens = form.elements.lens?.value || "money";
    if (!boro) {
      delete filter.borough;
      delete filter.boro;
    } else if (placeLens === "land") {
      filter.boro = boro;
      delete filter.borough;
    } else {
      filter.borough = boro;
      delete filter.boro;
    }
  }
  syncMoneyLeadTimeControls(form, filter);
  const freqField = form.querySelector("[data-following-sentence-freq]") || form.querySelector('input[name="freq"]:checked');
  const frequency = freqField?.value === "weekly" ? "weekly" : "daily";
  const hiddenFilter = form.elements.filter;
  if (hiddenFilter) hiddenFilter.value = JSON.stringify(filter);
  const subscribeFilter = root?.querySelector("[data-following-subscribe-form] [name=filter]");
  if (subscribeFilter) subscribeFilter.value = JSON.stringify(filter);
  return {
    lens,
    filter,
    frequency,
  };
}

function syncCouncilFieldVisibility(form) {
  const field = form?.querySelector("[data-following-council-field]");
  if (!field) return;
  const lens = form.elements.lens?.value || root?.dataset.followingLens || "money";
  field.hidden = lens !== "district";
}

function syncCommunityBoardFieldVisibility(form) {
  const field = form?.querySelector("[data-following-community-board-field]");
  if (!field) return;
  const lens = form.elements.lens?.value || root?.dataset.followingLens || "money";
  field.hidden = lens !== "meetings";
}

function updateRuleLine() {
  const form = root?.querySelector("[data-following-preview-form]");
  syncCouncilFieldVisibility(form);
  syncCommunityBoardFieldVisibility(form);
  const { lens, filter, frequency } = readRefineFilter();
  const sentence = composeWatchRuleSentence(lens, filter);
  for (const line of root.querySelectorAll("[data-following-rule-line]")) {
    line.textContent = sentence;
  }
  for (const line of root.querySelectorAll("[data-following-identity-rule]")) {
    line.textContent = sentence;
  }
  const cadenceLabel = followingCadenceLabel(frequency, globalThis.t);
  for (const label of root.querySelectorAll("[data-following-identity-cadence]")) {
    label.textContent = cadenceLabel;
  }
  const subFreq = root.querySelector("[data-following-subscribe-freq]");
  if (subFreq) subFreq.value = frequency;
  // Keep cadence card selection styling in brand tokens.
  for (const card of root.querySelectorAll(".following-cadence-card")) {
    const input = card.querySelector('input[type="radio"]');
    card.classList.toggle("is-selected", !!(input && input.checked));
  }
}

function scheduleDebouncedPreview() {
  const form = root?.querySelector("[data-following-preview-form]");
  if (!form || !form.querySelector("[data-following-precise]")) return;
  window.clearTimeout(previewTimer);
  previewTimer = window.setTimeout(() => {
    if (typeof form.requestSubmit === "function") form.requestSubmit();
    else form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
  }, TEXT_QUERY_UI.debounceMs);
}

function wireRefineLive() {
  const form = root?.querySelector("[data-following-preview-form]");
  if (!form || form.dataset.ruleLive === "true") return;
  form.dataset.ruleLive = "true";
  form.addEventListener("input", (event) => {
    updateRuleLine();
    if (event.target?.closest?.("[data-following-precise], [data-following-refine], [data-following-availability]")) {
      scheduleDebouncedPreview();
    }
  });
  form.addEventListener("change", (event) => {
    updateRuleLine();
    if (event.target?.closest?.("[data-following-precise], [data-following-refine], [data-following-availability]")) {
      scheduleDebouncedPreview();
    }
  });
  syncCouncilFieldVisibility(form);
  syncCommunityBoardFieldVisibility(form);
  syncAvailabilityControls(form);
  updateRuleLine();
  window.applyStrings?.();
}

function watchCountFromPersonal() {
  const host = root?.querySelector("[data-personal-watch-list]");
  if (!host) return 0;
  if (host.querySelector("[data-session-recognized='false']") && !host.querySelector("[data-following-default-watch-receipt]")) {
    return 0;
  }
  return host.querySelectorAll("[data-watch-key]").length;
}

function syncLocationForTab(tab, historyMode = "replace") {
  if (historyMode === "none" || !globalThis.history) return;
  const current = String(location.hash || "").replace(/^#/, "");
  const next = tab === "watches" ? "your-following" : tab;
  if (historyMode === "replace" && tab === "create" && !current) return;
  if (current === next) return;
  const url = followingUrlForTab(location, tab);
  if (historyMode === "push") history.pushState({ followingTab: tab }, "", url);
  else history.replaceState({ followingTab: tab }, "", url);
}

function setTab(tab, { historyMode = "replace" } = {}) {
  if (!root) return;
  if (root.dataset.followingSentenceForm === "true") {
    const tabs = root.querySelectorAll("[data-following-tab]");
    for (const button of tabs) {
      const on = button.dataset.followingTab === tab;
      button.setAttribute("aria-selected", on ? "true" : "false");
      button.classList.toggle("is-selected", on);
    }
    const panelId = tab === "watches" ? "your-following" : tab;
    if (tab === "packs") {
      root.querySelector("[data-following-packs-disclosure]")?.setAttribute("open", "");
    }
    root.querySelector(`#${panelId}`)?.scrollIntoView?.({ block: "start" });
    syncLocationForTab(tab, historyMode);
    return;
  }
  const tabs = root.querySelectorAll("[data-following-tab]");
  for (const button of tabs) {
    const on = button.dataset.followingTab === tab;
    button.setAttribute("aria-selected", on ? "true" : "false");
    button.classList.toggle("is-selected", on);
  }
  for (const panel of root.querySelectorAll("[data-following-panel]")) {
    const match = panel.dataset.followingPanel === tab;
    panel.hidden = !match;
    if (match && panel.id === "your-following") {
      panel.querySelector("details.following-personal-details")?.setAttribute("open", "");
    }
    if (match && panel.id === "packs") {
      panel.querySelector("[data-following-packs-disclosure]")?.setAttribute("open", "");
    }
  }
  const workspace = root.querySelector("[data-following-panel-workspace]");
  if (workspace) workspace.hidden = tab !== "create";
  const suggestions = root.querySelector("[data-following-suggestions]");
  if (suggestions) suggestions.hidden = tab !== "create";
  if (tab === "watches") {
    const personal = root.querySelector("#your-following");
    const tabsBar = root.querySelector("[data-following-tabs]");
    const hero = root.querySelector(".following-hero");
    const insertAfter = tabsBar || hero;
    if (personal && insertAfter) insertAfter.after(personal);
  }
  syncLocationForTab(tab, historyMode);
}

function requestedTab(fallback) {
  return requestedFollowingTab(location, fallback);
}

function wireTabs(defaultTab = "create", { reset = false } = {}) {
  const tabs = root?.querySelector("[data-following-tabs]");
  if (!tabs) return;
  tabs.hidden = false;
  if (!tabs.dataset.wired) {
    tabs.dataset.wired = "true";
    for (const button of tabs.querySelectorAll("[data-following-tab]")) {
      button.addEventListener("click", () => setTab(button.dataset.followingTab, { historyMode: "push" }));
    }
  }
  if (reset || !tabs.dataset.selected) {
    setTab(requestedTab(defaultTab));
    tabs.dataset.selected = "true";
  }
}

function promotePersonalWhenWatches() {
  if (!root) return;
  const count = watchCountFromPersonal();
  const personal = root.querySelector("#your-following");
  const create = root.querySelector("#create");
  const packs = root.querySelector("#packs");
  const tabs = root.querySelector("[data-following-tabs]");
  if (!personal || !create) return;

  if (root.dataset.followingSentenceForm === "true") {
    personal.dataset.followingPersonalMode = personal.classList.contains("following-personal--demoted")
      ? "demoted"
      : "secondary";
    return;
  }

  if (count < 1) {
    root.dataset.followingLayout = root.dataset.followingLayout === "create-first" ? "create-first" : "browse";
    personal.dataset.followingPersonalMode = personal.classList.contains("following-personal--demoted")
      ? "demoted"
      : "secondary";
    return;
  }

  // Recognized multi-watch / any-watch session: management first.
  root.dataset.followingLayout = "manage-first";
  personal.classList.remove("following-personal--demoted");
  personal.dataset.followingPersonalMode = "primary";
  const details = personal.querySelector("details.following-personal-details");
  if (details) {
    // Promote demoted markup into a full section heading when watches exist.
    // Reuse SSR copy already in the summary — no new English literals in this island.
    const kickerEl = details.querySelector(".following-kicker");
    const headingEl = details.querySelector("#following-personal-heading");
    const list = personal.querySelector("[data-personal-watch-list]");
    const status = personal.querySelector("[data-personal-status]");
    if (kickerEl && headingEl && list) {
      const kicker = document.createElement("p");
      kicker.className = "following-kicker";
      kicker.textContent = kickerEl.textContent || "";
      const heading = document.createElement("h2");
      heading.id = "following-personal-heading";
      heading.textContent = headingEl.textContent || "";
      personal.replaceChildren(kicker, heading, list);
      if (status) personal.append(status);
    }
  }
  // Order: watches → create → workspace → packs
  const hero = root.querySelector(".following-hero");
  const insertAfter = tabs || hero;
  if (insertAfter) {
    insertAfter.after(personal);
    personal.after(create);
    const workspace = root.querySelector("[data-following-workspace]");
    if (workspace) create.after(workspace);
    if (packs && workspace) workspace.after(packs);
    else if (packs) create.after(packs);
  }
  if (tabs) {
    wireTabs("watches", { reset: true });
  }
  wirePersonalForms();
  duplicateWarning();
}

function personalHost() {
  return root?.querySelector("[data-personal-watch-list]");
}

function personalStatus() {
  return root?.querySelector("[data-personal-status]");
}

function stampPersonalHost(state) {
  const host = personalHost();
  if (!host) return;
  host.dataset.personalState = state;
  host.setAttribute("aria-busy", state === "loading" ? "true" : "false");
}

function offerStatusRetry() {
  const status = personalStatus();
  if (!status || status.querySelector("[data-personal-retry]")) return;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "following-personal-retry";
  button.dataset.personalRetry = "true";
  button.textContent = msg("msgPersonalRetry");
  status.append(" ", button);
}

function paintPersonalIsland(state, { keepExisting = false } = {}) {
  const host = personalHost();
  if (!host) return;
  const hasWatches = Boolean(host.querySelector("[data-watch-key]"));
  if (keepExisting && hasWatches && (state === "loading" || state === "unavailable" || state === "error")) {
    stampPersonalHost(state === "loading" ? (host.dataset.personalState || "recognized") : state);
    if (state === "unavailable" || state === "error") offerStatusRetry();
    return;
  }
  stampPersonalHost(state);
  if (state === "recognized") return;
  host.innerHTML = followingPersonalIslandHtml(state);
}

function focusWatch(key) {
  if (!key || typeof CSS === "undefined" || typeof CSS.escape !== "function") return;
  const card = personalHost()?.querySelector(`[data-watch-key="${CSS.escape(key)}"]`);
  if (!card) return;
  if (!card.hasAttribute("tabindex")) card.setAttribute("tabindex", "-1");
  card.focus();
}

function markManagementDestination() {
  const url = followingManagementUrl(location);
  if (`${location.pathname}${location.search}${location.hash}` === url) return;
  history.replaceState({ followingTab: "watches" }, "", url);
}

async function loadPersonal({ keepExisting = false, focusWatchKey = "" } = {}) {
  const host = personalHost();
  if (!host) return;
  followingRum.retrievalStart();
  paintPersonalIsland("loading", { keepExisting });
  try {
    if (location.origin === "https://cityscroll.org" && root.dataset.personalUrl === "https://api.cityscroll.org/following/personal") {
      root.dataset.personalUrl = "/following/personal";
    }
    const response = await fetch(root.dataset.personalUrl, { credentials: "include", headers: { Accept: "text/html" } });
    if (!response.ok) {
      followingRum.watchListReady({ resultState: "unavailable" });
      paintPersonalIsland("unavailable", { keepExisting });
      const status = personalStatus();
      if (keepExisting && status && host.querySelector("[data-watch-key]")) {
        status.textContent = msg("msgPersonalLoadError");
        offerStatusRetry();
      }
      return;
    }
    host.innerHTML = await response.text();
    consumeDefaultWatchReceiptIntoPersonal();
    const nextState = followingPersonalUiState({
      sessionRecognized: host.querySelector("[data-session-recognized]")?.getAttribute("data-session-recognized") === "true",
      watchCount: host.querySelectorAll("[data-watch-key]").length,
      responseOk: true,
    });
    stampPersonalHost(host.querySelector("[data-personal-state]")?.getAttribute("data-personal-state") || nextState);
    followingRum.watchListReady({ resultState: followingPersonalOutcomeFromHost(host) });
    wirePersonalForms();
    duplicateWarning();
    promotePersonalWhenWatches();
    if (focusWatchKey) focusWatch(focusWatchKey);
  } catch {
    followingRum.watchListReady({ resultState: "error" });
    paintPersonalIsland("error", { keepExisting });
    const status = personalStatus();
    if (keepExisting && status && host.querySelector("[data-watch-key]")) {
      status.textContent = msg("msgPersonalLoadError");
      offerStatusRetry();
    }
  }
}

function wireFollowingScopeNavigation() {
  root.querySelectorAll('a[data-following-scope-axis], [data-filter-href]').forEach(control => {
    const attribute = control.hasAttribute("data-filter-href") ? "data-filter-href" : "href";
    const url = new URL(control.getAttribute(attribute), location.href);
    if (window.LANG) url.searchParams.set("lang", window.LANG);
    control.setAttribute(attribute, url.pathname + url.search + url.hash);
  });
  installFilterChipNavigation(root, { assign(href) {
    const url = new URL(href, location.href);
    if (window.LANG) url.searchParams.set("lang", window.LANG);
    location.assign(url.href);
  } });
}

function adoptFollowingDocument(html) {
  const next = new DOMParser().parseFromString(html, "text/html");
  const nextRoot = next.querySelector("[data-following-root]");
  if (nextRoot && root) {
    if (nextRoot.dataset.followingJourney) root.dataset.followingJourney = nextRoot.dataset.followingJourney;
    if (nextRoot.dataset.followingLayout) root.dataset.followingLayout = nextRoot.dataset.followingLayout;
    if (nextRoot.dataset.followingLens) root.dataset.followingLens = nextRoot.dataset.followingLens;
    if (nextRoot.dataset.followingFilter) root.dataset.followingFilter = nextRoot.dataset.followingFilter;
  }
  const current = root.querySelector("[data-following-workspace]");
  const replacement = next.querySelector("[data-following-workspace]");
  if (replacement) {
    if (current) current.replaceWith(replacement);
    else root.querySelector("#create")?.after(replacement);
  }
  // Keep refine form + cadence in sync with the previewed document when present.
  const currentForm = root.querySelector("[data-following-preview-form]");
  const nextForm = next.querySelector("[data-following-preview-form]");
  if (currentForm && nextForm) {
    currentForm.replaceWith(nextForm);
    nextForm.addEventListener("submit", preview);
  }
  wireFollowingScopeNavigation();
  wireSubscribe();
  wireRefineLive();
  duplicateWarning();
  updateRuleLine();
  window.applyStrings?.();
}

function wirePersonalForms() {
  const host = personalHost();
  const status = personalStatus();
  if (!host) return;
  for (const form of host.querySelectorAll("form" + "[data-watch-action]")) {
    if (form.dataset.enhanced === "true") continue;
    const actionUrl = form.getAttribute("action") || "";
    const actionOrigin = new URL(actionUrl, location.href).origin;
    if (actionOrigin !== location.origin && actionOrigin !== "https://cityscroll.org") continue;
    form.dataset.enhanced = "true";
    form.addEventListener("submit", async (event) => {
      if (form.dataset.confirm && !globalThis.confirm(form.dataset.confirm)) {
        event.preventDefault();
        return;
      }
      event.preventDefault();
      const watchKey = form.closest("[data-watch-key]")?.getAttribute("data-watch-key") || "";
      const button = form.querySelector("button" + "[type=submit]");
      if (button) button.disabled = true;
      if (status) status.textContent = msg("msgPersonalSaving");
      try {
        const response = await fetch(actionUrl, {
          method: "POST",
          headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
          credentials: "include",
          body: new URLSearchParams(new FormData(form)),
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || !result.ok) throw new Error("watch-action");
        if (status) status.textContent = result.flash?.message || msg("msgPersonalSaved");
        markManagementDestination();
        await loadPersonal({ keepExisting: true, focusWatchKey: watchKey });
      } catch {
        if (status) status.textContent = msg("msgPersonalError");
        offerStatusRetry();
      } finally {
        if (button) button.disabled = false;
      }
    });
  }
}

function wirePersonalRecovery() {
  if (!root || root.dataset.personalRecoveryWired === "true") return;
  root.dataset.personalRecoveryWired = "true";
  root.addEventListener("click", (event) => {
    const retry = event.target.closest?.("[data-personal-retry]");
    if (retry) {
      event.preventDefault();
      loadPersonal({ keepExisting: true });
      return;
    }
    const create = event.target.closest?.("[data-following-create-recovery]");
    if (create) {
      event.preventDefault();
      setTab("create", { historyMode: "push" });
    }
  });
}

function wireLocationSync() {
  if (!root || root.dataset.locationSyncWired === "true") return;
  root.dataset.locationSyncWired = "true";
  window.addEventListener("popstate", async () => {
    await restoreFromLocation();
    setTab(requestedTab("create"), { historyMode: "none" });
  });
}

async function preview(event) {
  event.preventDefault();
  const form = event.currentTarget;
  updateRuleLine();
  const seq = ++previewSeq;
  const status = form.querySelector("[data-following-preview-status]");
  if (status) status.textContent = msg("msgPreviewLoading");
  try {
    const url = new URL(form.action);
    url.search = new URLSearchParams(new FormData(form)).toString();
    url.searchParams.set("preview_seq", String(seq));
    if (window.LANG && window.LANG !== "en") url.searchParams.set("lang", window.LANG);
    const response = await fetch(url, { headers: { Accept: "text/html" } });
    if (!response.ok) throw new Error("preview");
    const html = await response.text();
    if (!previewGenerationMatches(previewSeq, seq)) return;
    adoptFollowingDocument(html);
    window.applyStrings?.();
    if (url.origin === location.origin) history.replaceState({}, "", `${url.pathname}${url.search}`);
    root.querySelector("[data-following-preview-status]")?.replaceChildren(msg("msgPreviewReady"));
  } catch {
    if (previewSeq !== seq) return;
    if (status) status.textContent = msg("msgPreviewError");
  }
}

function wireSubscribe() {
  const form = root?.querySelector("[data-following-subscribe-form]");
  if (!form || form.dataset.enhanced === "true") return;
  form.dataset.enhanced = "true";
  form.addEventListener("submit", async (event) => {
    const warning = form.closest("[data-following-subscribe-panel]")?.querySelector("[data-duplicate-warning]");
    if (warning) {
      event.preventDefault();
      warning.focus?.();
      return;
    }
    if (!form.reportValidity()) return;
    event.preventDefault();
    // Sync cadence from the refine radio cards before POST.
    updateRuleLine();
    const status = form.querySelector("[data-following-submit-status]");
    const button = form.querySelector("[data-following-subscribe-submit]") || form.querySelector("button" + "[type=submit]");
    if (status) {
      status.textContent = msg("msgSubmitLoading");
      delete status.dataset.followingSubmitFailed;
    }
    if (button) button.disabled = true;
    form.querySelector("[data-following-subscribe-retry]")?.remove();
    const selectedFilter = form.elements.filter?.value;
    const selectedEmail = form.elements.email?.value;
    try {
      const body = Object.fromEntries(new FormData(form).entries());
      body.filter = JSON.parse(body.filter || "{}");
      if (new URL(form.action).pathname === "/subscribe") body.turnstileToken = await signupTurnstileToken(form);
      const response = await fetch(form.action, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.ok) throw new Error(result.reason || "subscribe");
      if (status) status.textContent = msg("msgSubmitReady");
      form.elements.email.value = "";
      await loadPersonal({ keepExisting: true });
      if (watchCountFromPersonal() > 0) {
        markManagementDestination();
        setTab("watches", { historyMode: "push" });
      }
    } catch {
      if (form.elements.filter && selectedFilter) form.elements.filter.value = selectedFilter;
      if (form.elements.email && selectedEmail) form.elements.email.value = selectedEmail;
      if (status) {
        status.textContent = msg("msgSubmitError");
        status.dataset.followingSubmitFailed = "true";
      }
      if (!form.querySelector("[data-following-subscribe-retry]")) {
        const retry = document.createElement("button");
        retry.type = "submit";
        retry.dataset.followingSubscribeRetry = "true";
        retry.textContent = msg("msgSubmitRetry");
        form.appendChild(retry);
      }
    } finally {
      if (button) button.disabled = false;
    }
  });
}

async function restoreFromLocation() {
  if (!root) return;
  try {
    const response = await fetch(`${location.pathname}${location.search}`, { headers: { Accept: "text/html" } });
    if (!response.ok) return;
    adoptFollowingDocument(await response.text());
    window.applyStrings?.();
    wireTabs(requestedTab("create"), { reset: true });
  } catch {
    /* current document remains the last honest state */
  }
}

if (root) {
  wireFollowingScopeNavigation();
  wireTabs("create");
  root.querySelector("[data-following-preview-form]")?.addEventListener("submit", preview);
  wireSubscribe();
  wireRefineLive();
  wirePersonalRecovery();
  wireLocationSync();
  followingRum.shellReady({
    hasRoot: true,
    hasCreatePanel: Boolean(root.querySelector('[data-following-panel="create"]')),
    hasPersonalHost: Boolean(root.querySelector("[data-personal-watch-list]")),
  });
  loadPersonal();
}

window.initSubpageLangSwitcher?.();
