// 'Add to a thread' link-first control for lead (/leads/<slug>) and case
// (/case/<id>) pages.
//
// Without JavaScript, the control is a plain link to the thread page carrying
// only the canonical lead or case address in `?pin=`. With JavaScript,
// site/add_to_thread_client.mjs checks the existing session read, shows either
// a one-line sign-in notice or a chooser of the reader's threads plus 'New
// thread', pins through the account API with only the address, and confirms in
// place.

import { isSafeSameOriginPath, resolveProcurementBridge } from "./external_bridge.mjs";

export const THREAD_PAGE_BASE_PATH = "/procurement/research/notebook";
export const CIVIC_THREAD_SESSION_URL = "/session";
export const CIVIC_THREAD_SIGNIN_URL = "/following/";

function pickPath(value) {
  return isSafeSameOriginPath(value) ? String(value).trim() : "";
}

function rawValidatedBridge(options = {}) {
  const candidates = [
    options.externalBridge,
    options.externalBridges,
    options.env?.EXTERNAL_BRIDGES_JSON,
    globalThis.__CITYSCROLL_EXTERNAL_BRIDGES__,
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    let obj = candidate;
    if (typeof candidate === "string") {
      try {
        obj = JSON.parse(candidate);
      } catch {
        continue;
      }
    }
    if (!obj || typeof obj !== "object") continue;
    if (!resolveProcurementBridge({ externalBridge: obj })) continue;
    const raw = obj.procurement && typeof obj.procurement === "object" ? obj.procurement : obj;
    return raw;
  }
  return null;
}

/** Session and thread-list endpoints. Product routes come only from a validated bridge. */
export function resolveThreadPinEndpoints(options = {}) {
  const bridge = rawValidatedBridge(options);
  return {
    sessionUrl: pickPath(options.sessionUrl) || pickPath(bridge?.threadSessionPath) || CIVIC_THREAD_SESSION_URL,
    resourcesUrl: pickPath(options.resourcesUrl) || pickPath(bridge?.threadResourcesPath) || "",
    signinUrl: pickPath(options.signinUrl) || pickPath(bridge?.threadSignInPath) || CIVIC_THREAD_SIGNIN_URL,
  };
}

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
}[char]));

/** Link-first no-script href carrying only the lead or case address. */
export function addToThreadHref(address) {
  const clean = String(address || "").trim();
  const params = new URLSearchParams();
  if (clean) params.set("pin", clean);
  const query = params.toString();
  return query ? `${THREAD_PAGE_BASE_PATH}?${query}` : THREAD_PAGE_BASE_PATH;
}

export const ADD_TO_THREAD_STYLE = `
.thread-pin-control{position:relative;display:inline-flex;flex-direction:column;align-items:flex-start;gap:8px;margin-top:14px}
.thread-pin-link{display:inline-flex;align-items:center;min-height:38px;padding:6px 14px;border-radius:8px;border:1.5px solid var(--color-action);background:var(--card);color:var(--color-action)!important;font:600 .9rem/1.3 var(--ui);text-decoration:none}
.thread-pin-link:hover{background:var(--cs-action-tint)}
.thread-pin-panel{max-width:420px;width:100%;box-sizing:border-box;padding:14px 16px;background:var(--card);border:1px solid var(--rule-strong);border-radius:10px;box-shadow:0 8px 22px color-mix(in srgb,var(--ink) 12%,transparent);font-size:.9rem;line-height:1.45;color:var(--ink)}
.thread-pin-panel p{margin:0}
.thread-pin-panel p+p,.thread-pin-panel p+form,.thread-pin-panel ul+form{margin-top:10px}
.thread-pin-list{list-style:none;margin:10px 0 0;padding:0;display:grid;gap:6px}
.thread-pin-choice{display:flex;justify-content:space-between;align-items:center;width:100%;min-height:38px;padding:7px 12px;border:1px solid var(--rule-strong);border-radius:8px;background:var(--paper);color:var(--ink);font:500 .9rem/1.3 var(--ui);text-align:left;cursor:pointer}
.thread-pin-choice:hover{border-color:var(--color-action);color:var(--color-action)}
.thread-pin-new{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}
.thread-pin-new input{flex:1 1 160px;min-width:0;min-height:36px;padding:6px 10px;border:1px solid var(--rule-strong);border-radius:8px;font:inherit;color:var(--ink);background:var(--paper)}
.thread-pin-new button{min-height:36px;padding:6px 14px;border:0;border-radius:8px;background:var(--color-action);color:var(--card);font:600 .88rem/1.3 var(--ui);cursor:pointer}
.thread-pin-confirm{color:var(--color-brand);font-weight:600}
.thread-pin-error{color:#7c2323}
`;

/** Render the link-first 'Add to a thread' control for one lead or case address. */
export function renderAddToThreadControl({
  address,
  sessionUrl,
  resourcesUrl,
  signinUrl,
  env = null,
  externalBridge = null,
} = {}) {
  const endpoints = resolveThreadPinEndpoints({ sessionUrl, resourcesUrl, signinUrl, env, externalBridge });
  const href = addToThreadHref(address);
  const resourcesAttr = endpoints.resourcesUrl ? ` data-resources-url="${esc(endpoints.resourcesUrl)}"` : "";
  return `<div class="thread-pin-control" data-thread-pin-root data-pin-address="${esc(address)}" data-session-url="${esc(endpoints.sessionUrl)}"${resourcesAttr} data-signin-url="${esc(endpoints.signinUrl)}">
<a class="thread-pin-link" href="${esc(href)}" data-add-to-thread aria-expanded="false">Add to a thread</a>
<div class="thread-pin-panel" data-thread-pin-panel hidden></div>
<p class="sr-only" role="status" aria-live="polite" data-thread-pin-status></p>
</div>`;
}
