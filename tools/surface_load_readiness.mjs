// Readiness for the public surface-load sampler.
//
// The browser predicate is what the live Chromium walk waits on. The markup
// assessor is the same rule over a document string, so the contract test can
// show that legacy hooks miss current canonical pages and that title, shell,
// generic heading, wrong id, unresolved navigation, and placeholder text do
// not count as rendered content.

export const READY_TIMEOUT_MS = 60_000;

const GENERIC_HEADING = /^(contracts|open rfps · contracts|recent awards · contracts|rules|meetings|vendors?|public record|cityscroll|page not found|procurement not found|vendor not found|notice not found|city record|follow what new york city is doing)$/i;
const PLACEHOLDER_TEXT = /loading notice|building profile|loading…/i;
const LEGACY_FRAGMENT = /^(money|rules|meetings|land|property|notice\/|vendor\/)/;

const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);

function decodeEntities(value) {
  return String(value || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;|&apos;/g, "'");
}

function parseStartTag(body) {
  const match = /^([A-Za-z][\w:-]*)/.exec(body);
  const tag = (match ? match[1] : "div").toLowerCase();
  let rest = body.slice(match ? match[0].length : 0).trim();
  const attrs = {};
  while (rest) {
    const attr = /^([^\s=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/.exec(rest);
    if (!attr) break;
    attrs[attr[1].toLowerCase()] = decodeEntities(attr[2] ?? attr[3] ?? attr[4] ?? "");
    rest = rest.slice(attr[0].length).trim();
  }
  return { tag, attrs };
}

export function parseMarkup(html) {
  const root = { type: "element", tag: "#document", attrs: {}, children: [], parent: null };
  const stack = [root];
  const source = String(html || "");
  let index = 0;
  while (index < source.length) {
    if (source.startsWith("<!--", index)) {
      const end = source.indexOf("-->", index + 4);
      index = end < 0 ? source.length : end + 3;
      continue;
    }
    if (source[index] === "<") {
      if (source.startsWith("<!", index)) {
        const end = source.indexOf(">", index);
        index = end < 0 ? source.length : end + 1;
        continue;
      }
      const end = source.indexOf(">", index);
      if (end < 0) break;
      const token = source.slice(index + 1, end).trim();
      index = end + 1;
      if (token.startsWith("/")) {
        const name = token.slice(1).trim().split(/\s+/)[0].toLowerCase();
        for (let depth = stack.length - 1; depth > 0; depth -= 1) {
          if (stack[depth].tag === name) {
            stack.length = depth;
            break;
          }
        }
        continue;
      }
      const selfClosing = token.endsWith("/");
      const parsed = parseStartTag(selfClosing ? token.slice(0, -1).trim() : token);
      const node = { type: "element", tag: parsed.tag, attrs: parsed.attrs, children: [], parent: stack[stack.length - 1] };
      stack[stack.length - 1].children.push(node);
      if (!selfClosing && !VOID_TAGS.has(parsed.tag)) {
        stack.push(node);
        if (parsed.tag === "script" || parsed.tag === "style") {
          const close = new RegExp(`</${parsed.tag}\\s*>`, "i");
          const rest = source.slice(index);
          const found = close.exec(rest);
          const text = found ? rest.slice(0, found.index) : rest;
          if (text) node.children.push({ type: "text", text, parent: node });
          index += found ? found.index + found[0].length : rest.length;
          stack.pop();
        }
      }
      continue;
    }
    const next = source.indexOf("<", index);
    const text = source.slice(index, next < 0 ? source.length : next);
    if (text) stack[stack.length - 1].children.push({ type: "text", text, parent: stack[stack.length - 1] });
    index = next < 0 ? source.length : next;
  }
  return root;
}

function walk(node, visit) {
  if (!node || node.type !== "element") return;
  visit(node);
  for (const child of node.children) {
    if (child.type === "element") walk(child, visit);
  }
}

function elementText(node) {
  if (!node) return "";
  if (node.type === "text") return node.text;
  if (node.tag === "script" || node.tag === "style") return "";
  return node.children.map(elementText).join(" ");
}

function normalizedText(node) {
  return decodeEntities(elementText(node)).replace(/\s+/g, " ").trim();
}

function classList(node) {
  return new Set(String(node.attrs.class || "").split(/\s+/).filter(Boolean));
}

function splitOutside(selector, separator) {
  const parts = [];
  let start = 0;
  let quote = "";
  let bracket = 0;
  let paren = 0;
  for (let index = 0; index < selector.length; index += 1) {
    const char = selector[index];
    if (quote) {
      if (char === quote) quote = "";
      continue;
    }
    if (char === "\"" || char === "'") {
      quote = char;
      continue;
    }
    if (char === "[") bracket += 1;
    else if (char === "]" && bracket) bracket -= 1;
    else if (char === "(") paren += 1;
    else if (char === ")" && paren) paren -= 1;
    else if (char === separator && !bracket && !paren) {
      parts.push(selector.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(selector.slice(start));
  return parts;
}

function matchCompound(element, compound) {
  const source = String(compound || "").trim();
  if (!source || source === "*") return element.tag !== "#document";
  let tag = "";
  let id = "";
  const classes = [];
  const attrs = [];
  const nots = [];
  const token = /([A-Za-z][\w:-]*|[#.][A-Za-z_-][\w-]*|\[[^\]]+\]|:not\([^)]+\))/gy;
  let cursor = 0;
  for (const match of source.matchAll(token)) {
    if (match.index !== cursor) return false;
    cursor = match.index + match[0].length;
    const part = match[0];
    if (part.startsWith("#")) id = part.slice(1);
    else if (part.startsWith(".")) classes.push(part.slice(1));
    else if (part.startsWith("[")) {
      const body = part.slice(1, -1).trim();
      const parsed = /^([^\s~|^$*=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]]+)))?$/.exec(body);
      if (!parsed) return false;
      attrs.push([parsed[1].toLowerCase(), parsed[2] ?? parsed[3] ?? parsed[4] ?? null]);
    } else if (part.startsWith(":not(")) nots.push(part.slice(5, -1).trim());
    else tag = part.toLowerCase();
  }
  if (cursor !== source.length) return false;
  if (tag && element.tag !== tag) return false;
  if (id && element.attrs.id !== id) return false;
  const classesOnElement = classList(element);
  if (classes.some((name) => !classesOnElement.has(name))) return false;
  for (const [name, value] of attrs) {
    if (!Object.hasOwn(element.attrs, name)) return false;
    if (value !== null && element.attrs[name] !== value) return false;
  }
  return nots.every((inner) => !matchCompound(element, inner));
}

function tokenizeComplex(selector) {
  const parts = [];
  let quote = "";
  let bracket = 0;
  let paren = 0;
  let current = "";
  const push = (combinator) => {
    const compound = current.trim();
    if (compound) parts.push({ compound, combinator });
    current = "";
  };
  for (let index = 0; index < selector.length; index += 1) {
    const char = selector[index];
    if (quote) {
      current += char;
      if (char === quote) quote = "";
      continue;
    }
    if (char === "\"" || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === "[") bracket += 1;
    else if (char === "]" && bracket) bracket -= 1;
    else if (char === "(") paren += 1;
    else if (char === ")" && paren) paren -= 1;
    if (!bracket && !paren && (char === ">" || char === " ")) {
      let next = index;
      while (selector[next] === " ") next += 1;
      const combinator = selector[index] === ">" || selector[next] === ">" ? ">" : " ";
      if (selector[next] === ">") next += 1;
      while (selector[next] === " ") next += 1;
      push(combinator);
      index = next - 1;
      continue;
    }
    current += char;
  }
  push(" ");
  return parts.filter((part) => part.compound);
}

export function matchesSelector(element, selector) {
  if (!element || element.type !== "element") return false;
  return splitOutside(String(selector || ""), ",").some((alternative) => {
    const parts = tokenizeComplex(alternative.trim());
    if (!parts.length || !matchCompound(element, parts[parts.length - 1].compound)) return false;
    let node = element;
    for (let index = parts.length - 2; index >= 0; index -= 1) {
      const combinator = parts[index + 1].combinator;
      if (combinator === ">") {
        node = node.parent;
        if (!node || node.tag === "#document" || !matchCompound(node, parts[index].compound)) return false;
        continue;
      }
      node = node.parent;
      let found = false;
      while (node && node.tag !== "#document") {
        if (matchCompound(node, parts[index].compound)) {
          found = true;
          break;
        }
        node = node.parent;
      }
      if (!found) return false;
    }
    return true;
  });
}

function elementsWithin(root) {
  const found = [];
  walk(root, (element) => {
    if (element !== root) found.push(element);
  });
  return found;
}

function firstMatch(root, selector) {
  if (matchesSelector(root, selector)) return root;
  return elementsWithin(root).find((element) => matchesSelector(element, selector)) || null;
}

function attributeValues(root, name) {
  const values = [];
  walk(root, (element) => {
    if (Object.hasOwn(element.attrs, name)) values.push(element.attrs[name]);
  });
  return values;
}

function firstHeading(root) {
  let heading = "";
  walk(root, (element) => {
    if (!heading && element.tag === "h1") heading = normalizedText(element);
  });
  return heading;
}

function classifyMiss(document, definition) {
  const identity = definition.identity;
  if (identity?.attribute) {
    const values = attributeValues(document, identity.attribute);
    if (values.length && !values.includes(identity.value)) return "wrong_id";
  }
  const text = normalizedText(document);
  if (PLACEHOLDER_TEXT.test(text)) return "placeholder";
  const heading = firstHeading(document);
  if (heading && GENERIC_HEADING.test(heading)) return "generic_heading";
  const title = elementsWithin(document).find((element) => element.tag === "title");
  const body = elementsWithin(document).find((element) => element.tag === "body" || element.tag === "main");
  if (title && !body) return "title";
  if (title && normalizedText(body) === normalizedText(title)) return "title";
  if (body) return "shell";
  return "title";
}

export function routeLocationReady(location, route) {
  const expectedRoute = String(route || "");
  if (!expectedRoute || expectedRoute.startsWith("#")) return true;
  let current;
  try {
    current = new URL(location, "https://cityscroll.org");
  } catch {
    return false;
  }
  const expected = new URL(expectedRoute, "https://cityscroll.org");
  const norm = (path) => (path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path);
  if (norm(current.pathname) !== norm(expected.pathname)) return false;
  const fragment = decodeURIComponent(current.hash.replace(/^#/, "")).split("?")[0];
  return !LEGACY_FRAGMENT.test(fragment);
}

export function assessMarkup({ html, location = "https://cityscroll.org/", definition }) {
  if (!routeLocationReady(location, definition.route)) {
    return { ready: false, reason: "unresolved_navigation" };
  }
  const document = parseMarkup(html);
  const root = firstMatch(document, definition.root_selector);
  if (!root) return { ready: false, reason: classifyMiss(document, definition) };
  const ready = firstMatch(root, definition.ready_selector);
  if (!ready) return { ready: false, reason: classifyMiss(document, definition) };
  const identity = definition.identity;
  if (identity?.attribute) {
    const values = attributeValues(root, identity.attribute);
    if (!values.includes(identity.value)) {
      return { ready: false, reason: values.length ? "wrong_id" : "shell" };
    }
  }
  const text = normalizedText(ready);
  if (!text || PLACEHOLDER_TEXT.test(text)) return { ready: false, reason: "placeholder" };
  if (GENERIC_HEADING.test(text)) return { ready: false, reason: "generic_heading" };
  if (text.length < 8) return { ready: false, reason: "generic_heading" };
  return { ready: true, reason: "ready" };
}

export function measureSurface(definition, page) {
  const phases = page.phases || [{ atMs: page.atMs ?? 0, html: page.html, location: page.location }];
  for (const phase of phases) {
    if (phase.atMs > READY_TIMEOUT_MS) continue;
    const result = assessMarkup({
      html: phase.html,
      location: phase.location ?? page.location,
      definition,
    });
    if (result.ready) return { status: "ok", elapsedMs: phase.atMs, reason: "ready" };
  }
  const last = phases[phases.length - 1] || { html: "", location: page.location };
  const result = assessMarkup({
    html: last.html,
    location: last.location ?? page.location,
    definition,
  });
  return { status: "incomplete", elapsedMs: READY_TIMEOUT_MS, reason: result.reason };
}

export function measureSet(definitions, pagesById) {
  const results = definitions.map((definition) => ({
    id: definition.id,
    ...measureSurface(definition, pagesById[definition.id]),
  }));
  return {
    incomplete: results.filter((result) => result.status !== "ok").length,
    elapsedMs: results.reduce((total, result) => total + result.elapsedMs, 0),
    results,
  };
}

// Live Chromium predicate. Keep this function free of module bindings so the
// sampler can install its source in the page.
export function surfaceContentReady(root, definition) {
  const generic = /^(contracts|open rfps · contracts|recent awards · contracts|rules|meetings|vendors?|public record|cityscroll|page not found|procurement not found|vendor not found|notice not found|city record|follow what new york city is doing)$/i;
  const placeholder = /loading notice|building profile|loading…/i;
  if (!root || typeof root.querySelector !== "function") return false;
  const ready = root.querySelector(definition.ready_selector);
  if (!ready) return false;
  const identity = definition.identity;
  if (identity && identity.attribute) {
    const carrier = typeof root.matches === "function" && root.matches(`[${identity.attribute}]`)
      ? root
      : root.querySelector(`[${identity.attribute}]`);
    if (!carrier || carrier.getAttribute(identity.attribute) !== identity.value) return false;
  }
  const text = String(ready.innerText || ready.textContent || "").replace(/\s+/g, " ").trim();
  if (text.length < 8 || generic.test(text) || placeholder.test(text)) return false;
  const blockers = root.querySelectorAll(".empty.skel, .skl");
  for (const element of blockers) {
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") continue;
    if (element.getClientRects().length > 0) return false;
  }
  return true;
}
