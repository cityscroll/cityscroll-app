/**
 * Config-driven External Product Bridge seam for the open-source Civic Hub.
 *
 * The public civic engine ships with zero hardcoded proprietary product names
 * or routes. An instance operator that mounts a separate product Worker on the
 * same origin may supply a bridge descriptor via:
 *   - `options.externalBridge` (explicit per-call object),
 *   - `options.env?.EXTERNAL_BRIDGES_JSON` (runtime Worker/Pages JSON var), or
 *   - `globalThis.__CITYSCROLL_EXTERNAL_BRIDGES__` (optional browser/test hook).
 *
 * Standalone open-source deployments leave all three unset and render pure
 * civic-hub views without external product links.
 */

export const EXTERNAL_BRIDGES_SCHEMA = "cityscroll.external_bridges.v1";

const SAFE_RELATIVE_PATH_RE = /^\/(?!\/)[a-zA-Z0-9._~:/?#[\]@!$&'()*+,;=%-]+$/;
const SAFE_PARAM_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

function cleanText(value, max = 160) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export function isSafeSameOriginPath(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512) return false;
  return SAFE_RELATIVE_PATH_RE.test(trimmed);
}

function safeTemplate(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512) return "";
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return "";
  if (/[\u0000-\u001f\u007f\s<>"]/.test(trimmed)) return "";
  return trimmed;
}

function normalizeProcurementDescriptor(raw) {
  if (!raw || typeof raw !== "object") return null;
  const basePath = isSafeSameOriginPath(raw.basePath) ? raw.basePath.trim() : "";
  const label = cleanText(raw.label, 80);
  if (!basePath || !label) return null;
  const returnFromParam = SAFE_PARAM_RE.test(String(raw.returnFromParam || "").trim())
    ? String(raw.returnFromParam).trim().toLowerCase()
    : "";
  return Object.freeze({
    id: SAFE_PARAM_RE.test(String(raw.id || "").trim()) ? String(raw.id).trim().toLowerCase() : returnFromParam || "external",
    label,
    basePath,
    browseBannerText: cleanText(raw.browseBannerText, 160),
    noticeFitHrefTemplate: safeTemplate(raw.noticeFitHrefTemplate),
    noticeFitLabel: cleanText(raw.noticeFitLabel, 120),
    noticeDocsHrefTemplate: safeTemplate(raw.noticeDocsHrefTemplate),
    noticeDocsLabel: cleanText(raw.noticeDocsLabel, 140),
    noticeSaveHrefTemplate: safeTemplate(raw.noticeSaveHrefTemplate),
    noticeSaveLabel: cleanText(raw.noticeSaveLabel, 120),
    agencyHrefTemplate: safeTemplate(raw.agencyHrefTemplate),
    agencyLabel: cleanText(raw.agencyLabel, 120),
    moneyReadinessLabel: cleanText(raw.moneyReadinessLabel, 120),
    returnFromParam,
    returnLabel: cleanText(raw.returnLabel, 120) || `← Return to ${label}`,
  });
}

export function parseExternalBridges(source) {
  if (!source) return null;
  let obj = source;
  if (typeof source === "string") {
    const trimmed = source.trim();
    if (!trimmed) return null;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object") return null;
  // Accept either the full envelope `{ schema, procurement: {...} }` or a direct procurement bridge object.
  const rawProc = obj.procurement && typeof obj.procurement === "object" ? obj.procurement : obj;
  const procurement = normalizeProcurementDescriptor(rawProc);
  if (!procurement) return null;
  return Object.freeze({
    schema: EXTERNAL_BRIDGES_SCHEMA,
    procurement,
  });
}

export function resolveProcurementBridge(options = {}) {
  const candidates = [
    options?.externalBridge,
    options?.externalBridges,
    options?.env?.EXTERNAL_BRIDGES_JSON,
    globalThis.__CITYSCROLL_EXTERNAL_BRIDGES__,
  ];
  for (const candidate of candidates) {
    const parsed = parseExternalBridges(candidate);
    if (parsed?.procurement) return parsed.procurement;
  }
  return null;
}

export function formatBridgeHref(template, vars = {}) {
  if (!template) return "";
  const rendered = template.replace(/\{([a-z0-9_]+)\}/gi, (_, key) =>
    encodeURIComponent(String(vars[key] ?? "")),
  );
  return isSafeSameOriginPath(rendered) ? rendered : "";
}

/**
 * Resolve an explicit external-product return pill from a URL's `?from=` query
 * parameter when a matching bridge is configured. Returns `{ href, label }` or `null`.
 */
export function externalReturnSpec(currentHref = "", options = {}) {
  const bridge = resolveProcurementBridge(options);
  if (!bridge || !bridge.returnFromParam) return null;
  const raw = String(currentHref || "").trim();
  if (!raw) return null;
  try {
    const url = new URL(raw, "https://cityscroll.org");
    const from = String(url.searchParams.get("from") || "").trim().toLowerCase();
    if (from === bridge.returnFromParam) {
      return Object.freeze({
        href: bridge.basePath,
        label: bridge.returnLabel,
      });
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Resolve a safe same-origin return link for Following (`originRoute`), using
 * a configured bridge's return label when the route sits under that bridge's
 * base path and a generic label otherwise.
 */
export function externalOriginReturnLink(originRoute = "", options = {}) {
  if (!isSafeSameOriginPath(originRoute)) return null;
  const cleanRoute = originRoute.trim();
  const bridge = resolveProcurementBridge(options);
  if (bridge) {
    const baseNoSlash = bridge.basePath.replace(/\/+$/, "");
    if (cleanRoute === baseNoSlash || cleanRoute.startsWith(`${baseNoSlash}/`)) {
      return Object.freeze({ href: cleanRoute, label: bridge.returnLabel });
    }
  }
  return Object.freeze({ href: cleanRoute, label: "← Return" });
}
