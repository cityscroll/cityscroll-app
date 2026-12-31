// 16:9 (1920x1080) SVG video card for lead and case pages.
//
// Shows only five elements:
//   1. CityScroll name
//   2. Title sentence (wrapped to at most 3 lines, >= 40px)
//   3. Out-of line (>= 38px)
//   4. Read on <date> (>= 36px)
//   5. Full dated address (>= 36px)
//
// Pure string rendering on the edge; PNG export at 1920x1080 happens in the
// browser via canvas in site/cite_or_reproduce_client.mjs.

import { formatHumanDate } from "./human_date.mjs";

export const VIDEO_CARD_WIDTH = 1920;
export const VIDEO_CARD_HEIGHT = 1080;
export const VIDEO_CARD_MIN_FONT_PX = 36;

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));

function cleanText(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

/** Word-wrap text into lines up to `maxChars`, capped at `maxLines`. */
export function wrapCardLines(text, maxChars, maxLines) {
  const words = cleanText(text).split(" ").filter(Boolean);
  if (!words.length) return [];
  const lines = [];
  let current = "";
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxChars || !current) {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
      if (lines.length === maxLines - 1) {
        const rest = words.slice(i).join(" ");
        lines.push(rest);
        return lines;
      }
    }
  }
  if (current) lines.push(current);
  return lines;
}

function chooseTitleLayout(title) {
  const text = cleanText(title);
  // Step through sizes from largest to smallest (all >= 40px, above the 36px floor)
  // so every published lead title fits in <= 3 lines inside 1680px width.
  const tiers = [
    { size: 74, lineHeight: 90, maxChars: 34 },
    { size: 64, lineHeight: 78, maxChars: 40 },
    { size: 54, lineHeight: 68, maxChars: 48 },
    { size: 46, lineHeight: 58, maxChars: 56 },
    { size: 40, lineHeight: 52, maxChars: 64 },
  ];
  for (const tier of tiers) {
    const lines = wrapCardLines(text, tier.maxChars, 3);
    if (lines.length <= 3 && lines.every((line) => line.length <= tier.maxChars + 4)) {
      return { ...tier, lines };
    }
  }
  const fallback = tiers[tiers.length - 1];
  const lines = wrapCardLines(text, fallback.maxChars, 3);
  if (lines.length === 3 && lines[2].length > fallback.maxChars + 4) {
    lines[2] = `${lines[2].slice(0, fallback.maxChars - 1).trimEnd()}…`;
  }
  return { ...fallback, lines };
}

function chooseOutOfLayout(outOfLine) {
  const text = cleanText(outOfLine);
  if (!text) return { size: 40, lineHeight: 52, lines: [] };
  const tiers = [
    { size: 42, lineHeight: 54, maxChars: 62 },
    { size: 38, lineHeight: 48, maxChars: 70 },
    { size: 36, lineHeight: 46, maxChars: 76 },
  ];
  for (const tier of tiers) {
    const lines = wrapCardLines(text, tier.maxChars, 2);
    if (lines.length <= 2 && lines.every((line) => line.length <= tier.maxChars + 4)) {
      return { ...tier, lines };
    }
  }
  const fallback = tiers[tiers.length - 1];
  return { ...fallback, lines: wrapCardLines(text, fallback.maxChars, 2) };
}

/**
 * Render a 1920x1080 16:9 SVG card for video and social previews.
 * Only renders CityScroll, title, out-of line, Read on <date>, and full dated address.
 */
export function renderVideoCardSvg({
  title = "",
  outOfLine = "",
  readDate = "",
  datedUrl = "",
} = {}) {
  const cleanTitle = cleanText(title);
  const cleanOutOf = cleanText(outOfLine);
  const readHuman = formatHumanDate(readDate) || cleanText(readDate);
  const readLabel = readHuman ? `Read on ${readHuman}` : "";
  const cleanUrl = cleanText(datedUrl);

  const titleLayout = chooseTitleLayout(cleanTitle);
  const outOfLayout = chooseOutOfLayout(cleanOutOf);

  const blocks = [];
  blocks.push(`<text x="120" y="148" class="card-brand">CityScroll</text>`);
  blocks.push(`<rect x="120" y="176" width="96" height="6" rx="3" fill="#173b56"/>`);

  let y = 304;
  for (const line of titleLayout.lines) {
    blocks.push(`<text x="120" y="${y}" class="card-title" font-size="${titleLayout.size}">${esc(line)}</text>`);
    y += titleLayout.lineHeight;
  }

  let outY = Math.max(y + 44, 620);
  for (const line of outOfLayout.lines) {
    blocks.push(`<text x="120" y="${outY}" class="card-out-of" font-size="${outOfLayout.size}">${esc(line)}</text>`);
    outY += outOfLayout.lineHeight;
  }

  blocks.push(`<line x1="120" y1="816" x2="1800" y2="816" stroke="#d5cfc2" stroke-width="2"/>`);
  if (readLabel) {
    blocks.push(`<text x="120" y="888" class="card-read">${esc(readLabel)}</text>`);
  }
  const urlClass = cleanUrl.length > 68 ? "card-url-sans" : "card-url-mono";
  if (cleanUrl) {
    blocks.push(`<text x="120" y="968" class="${urlClass}">${esc(cleanUrl)}</text>`);
  }

  const ariaLabel = [cleanTitle, cleanOutOf, readLabel, cleanUrl, "CityScroll"].filter(Boolean).join(". ");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${VIDEO_CARD_WIDTH}" height="${VIDEO_CARD_HEIGHT}" viewBox="0 0 ${VIDEO_CARD_WIDTH} ${VIDEO_CARD_HEIGHT}" role="img" aria-label="${esc(ariaLabel)}"><style>
.card-brand { font: 700 40px -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; fill: #173b56; letter-spacing: 0.04em; }
.card-title { font-family: Georgia, "Iowan Old Style", Palatino, serif; font-weight: 700; fill: #16181c; }
.card-out-of { font-family: Georgia, "Iowan Old Style", Palatino, serif; font-weight: 400; fill: #3b424d; }
.card-read { font: 500 38px -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; fill: #3b424d; }
.card-url-mono { font: 600 36px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; fill: #173b56; }
.card-url-sans { font: 600 36px -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; fill: #173b56; }
</style><rect width="${VIDEO_CARD_WIDTH}" height="${VIDEO_CARD_HEIGHT}" fill="#faf8f4"/><rect x="0" y="0" width="${VIDEO_CARD_WIDTH}" height="18" fill="#173b56"/>${blocks.join("")}</svg>`;
}
