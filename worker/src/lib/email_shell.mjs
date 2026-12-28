// One outer shell for every reader email: brand bar, a 600px column on a light
// ground, one sans-serif family, one footer, a hidden preview line, and a
// plain-text part from the same body.
//
// Light colors (measured contrast, WCAG relative luminance):
//   body #12181f on #ffffff = 17.85:1
//   footer #5b6470 on #ffffff = 6.00:1
//   footer #5b6470 on the page ground #f3f5f8 = 5.49:1
// Dark colors, applied under prefers-color-scheme: dark:
//   body #f4f7fb on #1c2736 = 14.03:1
//   footer #c5ced8 on #1c2736 = 9.47:1
//   brand #b9c7ff on #1c2736 = 9.10:1

import { emailT } from "./i18n.mjs";

// Same footer ink and size as digest_email.mjs FOOTER_STYLE. Kept here so the
// shell does not import the digest renderer (that file pulls site deadline code).
const FOOTER_STYLE = "color:#5b6470;font-size:13.5px";

export const EMAIL_SANS = "system-ui,-apple-system,'Segoe UI',sans-serif";
export const EMAIL_COLUMN_PX = 600;

const esc = (s) => String(s == null ? "" : s).replace(/[<>&"]/g, (c) => ({
  "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;",
}[c]));

export function htmlToPlain(html) {
  return String(html || "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<head[\s\S]*?<\/head>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h1|h2|h3|li|tr|table)>/gi, "\n")
    .replace(/<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, label) => {
      const words = label.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
      return words ? `${words} (${href})` : href;
    })
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * @returns {{ html: string, text: string }}
 */
export function renderEmailShell({
  lang = "en",
  preview = "",
  bodyHtml = "",
  changeHref = "",
  unsubscribeHref = "",
  unsubscribeLabel = "",
} = {}) {
  const why = emailT(lang, "email_why");
  const change = emailT(lang, "email_change_or_pause");
  const unsub = unsubscribeLabel || emailT(lang, "digest_unsubscribe");
  const immediate = emailT(lang, "digest_unsub_immediate");
  const later = emailT(lang, "digest_prefs_cutover");
  const previewText = String(preview || why).replace(/\s+/g, " ").trim();
  const changeLink = changeHref
    ? `<a href="${esc(changeHref)}" style="${FOOTER_STYLE}">${esc(change)}</a> · `
    : "";
  const footerHtml = `${esc(why)} ${changeLink}<a href="${esc(unsubscribeHref)}" style="${FOOTER_STYLE}">${esc(unsub)}</a> (one-click — ${esc(immediate)}). ${esc(later)}`;
  const html = `<!doctype html>
<html lang="${esc(lang)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<style>
  :root { color-scheme: light dark; }
  @media (prefers-color-scheme: dark) {
    .email-page { background:#152033 !important; }
    .email-column { background:#1c2736 !important; }
    .email-body, .email-body h1, .email-body h2, .email-body h3, .email-body p, .email-body li { color:#f4f7fb !important; }
    .email-footer, .email-footer a { color:#c5ced8 !important; }
    .email-brand { color:#b9c7ff !important; }
  }
</style>
</head>
<body class="email-page" style="margin:0;padding:0;background:#f3f5f8;">
<div data-email-preview="1" style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;font-size:1px;line-height:1px;color:#f3f5f8;">${esc(previewText)}</div>
<table data-email-shell="1" role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f5f8;width:100%;">
<tr><td align="center" style="padding:16px 8px;">
<table class="email-column" role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:600px;max-width:600px;background:#ffffff;font-family:${EMAIL_SANS};">
<tr><td class="email-brand" style="padding:24px 28px 8px;font:700 12px/1 ${EMAIL_SANS};letter-spacing:.16em;text-transform:uppercase;color:#1a44e0;">CityScroll</td></tr>
<tr><td class="email-body" style="padding:0 28px 8px;color:#12181f;font-family:${EMAIL_SANS};font-size:16px;line-height:1.5;">
${bodyHtml}
</td></tr>
<tr><td class="email-footer" style="padding:16px 28px 28px;${FOOTER_STYLE};font-family:${EMAIL_SANS};line-height:1.5;">
${footerHtml}
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
  const text = [
    previewText,
    "",
    htmlToPlain(bodyHtml),
    "",
    why,
    changeHref ? `${change}: ${changeHref}` : "",
    `${unsub}: ${unsubscribeHref}`,
    `one-click — ${immediate}`,
    later,
  ].filter((line) => line !== "").join("\n");
  return { html, text };
}

/** Plain-text part for a message already wrapped by renderEmailShell. */
export function emailPlainText(html) {
  return htmlToPlain(html);
}
