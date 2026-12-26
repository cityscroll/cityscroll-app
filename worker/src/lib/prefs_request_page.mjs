// The /prefs page a reader sees without a working manage link or session.
//
// One page in the shared hub header and footer: a heading naming alerts, one
// email field and one "Send link" button. An expired or unreadable link shows the
// same page with one short sentence. After a submission the page answers the
// same way whether or not the address has alerts, so it cannot be used to test
// who is subscribed. Pure: no I/O, so the markup is unit-tested on its own.
//
// The words render in English on the edge with data-i18n keys; site/i18n.js
// repaints them in the reader's language from the same dictionary entries, so
// the English fallback text here must equal STRINGS.en for each key.

import {
  renderCivicDocumentAssets,
  renderCivicDocumentMast,
  renderNodeFooter,
} from "../../../site/civic_document_chrome.mjs";

const SITE_ORIGIN = "https://cityscroll.org";
// The same public widget key the Following signup uses (site/signup_turnstile.mjs).
// The Worker verifies every token with the existing signup check.
export const PREFS_REQUEST_TURNSTILE_SITEKEY = "0x4AAAAAADtj-Mskk_RnVd5K";

export const PREFS_REQUEST_COPY = Object.freeze({
  prefs_request_heading: "Your alerts",
  prefs_request_lead: "Enter the email you used and we will send a link to change or stop your alerts.",
  prefs_request_email_label: "Email",
  prefs_request_send: "Send link",
  prefs_request_any_email: "The link in any CityScroll email also opens this page.",
  prefs_request_expired: "This link has expired.",
  prefs_request_sent: "If this address has CityScroll alerts, we sent it a link.",
  prefs_request_bad_email: "Enter a complete email address.",
  prefs_request_retry: "We could not send the link. Please try again.",
});

// Which notice sentence (if any) sits above the form.
const NOTICE_KEY = Object.freeze({
  expired: "prefs_request_expired",
  sent: "prefs_request_sent",
  "bad-email": "prefs_request_bad_email",
  retry: "prefs_request_retry",
});

function esc(value) {
  return String(value ?? "").replace(/[<>&"']/g, (char) => ({
    "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;",
  }[char]));
}

function line(key, tag = "p", attrs = "") {
  return `<${tag}${attrs} data-i18n="${key}">${esc(PREFS_REQUEST_COPY[key])}</${tag}>`;
}

const STYLE = `
.prefs-request{max-width:34rem;margin:0 auto;padding:32px 20px 48px;color:var(--color-text,#12181f)}
.prefs-request h1{font:600 2rem/1.2 "Space Grotesk",system-ui,sans-serif;margin:0 0 12px}
.prefs-request p{font-size:1.0625rem;line-height:1.55;margin:0 0 16px}
.prefs-request-notice{padding:12px 14px;border-radius:8px;border:1px solid var(--cs-caution-border,#e6c88a);background:var(--cs-caution-tint,#fbf1d8);color:var(--color-text,#12181f)}
.prefs-request-notice[data-notice="sent"]{border-color:var(--cs-success-border,#b6ddc3);background:var(--cs-success-tint,#e7f4ec)}
.prefs-request form{margin:20px 0 16px}
.prefs-request label{display:block;font-weight:600;margin:0 0 6px}
.prefs-request input[type=email]{display:block;width:100%;box-sizing:border-box;min-height:48px;padding:10px 12px;border:1px solid var(--color-border-strong,#7a828f);border-radius:8px;background:#fff;color:var(--color-text,#12181f);font:inherit;font-size:1.0625rem}
.prefs-request button{display:inline-block;min-height:48px;min-width:44px;margin-top:14px;padding:12px 22px;border:0;border-radius:8px;background:var(--color-action,#1a44e0);color:#fff;font:600 1.0625rem/1.2 system-ui,sans-serif;cursor:pointer}
.prefs-request button:hover{background:var(--color-action-hover,#10259e)}
.prefs-request input[type=email]:focus-visible,.prefs-request button:focus-visible,.prefs-request a:focus-visible{outline:3px solid var(--color-action,#1a44e0);outline-offset:2px}
.prefs-request-muted{color:var(--color-text-soft,#37414d)}
`;

/**
 * @param {object} [options]
 * @param {"expired"|"sent"|"bad-email"|"retry"|null} [options.notice]
 * @param {string} [options.i18nAssetVersion] deployed revision for the i18n cache key
 */
export function renderPrefsRequestPage({ notice = null, i18nAssetVersion = "" } = {}) {
  const noticeKey = NOTICE_KEY[notice] || null;
  const noticeHtml = noticeKey
    ? line(noticeKey, "p", ` class="prefs-request-notice" data-notice="${esc(notice)}" role="status"`)
    : "";
  const version = i18nAssetVersion ? `?v=${encodeURIComponent(i18nAssetVersion)}` : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Your alerts · CityScroll</title><meta name="robots" content="noindex">
<link rel="canonical" href="${SITE_ORIGIN}/prefs">${renderCivicDocumentAssets(`${SITE_ORIGIN}/`)}
<style>${STYLE}</style>
<script src="${SITE_ORIGIN}/i18n.js${version}"></script>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script></head>
<body><a class="skip" href="#main">Skip to content</a>
${renderCivicDocumentMast({ siteBase: SITE_ORIGIN })}
<main id="main" class="prefs-request">
${line("prefs_request_heading", "h1")}
${noticeHtml}
${line("prefs_request_lead")}
<form method="post" action="${SITE_ORIGIN}/prefs">
<input type="hidden" name="action" value="send_link">
<label for="prefs-request-email" data-i18n="prefs_request_email_label">${esc(PREFS_REQUEST_COPY.prefs_request_email_label)}</label>
<input id="prefs-request-email" type="email" name="email" autocomplete="email" required>
<div class="cf-turnstile" data-sitekey="${PREFS_REQUEST_TURNSTILE_SITEKEY}" data-action="signup" data-appearance="interaction-only"></div>
<button type="submit" data-i18n="prefs_request_send">${esc(PREFS_REQUEST_COPY.prefs_request_send)}</button>
</form>
${line("prefs_request_any_email", "p", ' class="prefs-request-muted"')}
</main>
${renderNodeFooter({ aboutHref: `${SITE_ORIGIN}/about.html`, guideHref: `${SITE_ORIGIN}/guide/` })}
</body></html>`.replace(/[ \t]+$/gm, "");
}

/** The email that carries the existing manage link. */
export function prefsLinkEmailHtml(manageUrl) {
  return `<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:560px;margin:0 auto;color:#12181f;background:#ffffff">
    <div style="font:700 12px/1 system-ui;letter-spacing:.16em;text-transform:uppercase;color:#1a44e0;margin:0 0 16px">CityScroll</div>
    <h1 style="font:600 24px/1.2 system-ui;margin:0 0 12px;color:#12181f">Your alerts</h1>
    <p style="margin:0 0 20px;color:#37414d;font:16px/1.55 Georgia,serif">Use this button to change or stop your CityScroll alerts.</p>
    <p style="margin:0 0 18px">
      <a href="${esc(manageUrl)}" style="display:inline-block;background:#1a44e0;color:#ffffff;text-decoration:none;font:700 16px/1.2 system-ui;padding:16px 28px;border-radius:8px">Change your alerts</a>
    </p>
    <p style="margin:16px 0 0;padding-top:12px;border-top:1px solid #dde1e7;color:#5b6470;font:12px/1.5 system-ui">Someone asked for this link on cityscroll.org. If it was not you, you can ignore this email.</p>
  </div>`;
}
