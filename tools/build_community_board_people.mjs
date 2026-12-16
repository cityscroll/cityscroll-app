#!/usr/bin/env node
/**
 * Reacquire community-board rosters and publish site/data/community_board_people.json.
 *
 * The scheduled refresh reads the Open Data board directory, then each board's
 * own members page. `--check` does not fetch. It checks the committed artifact.
 *
 *   node tools/build_community_board_people.mjs
 *   node tools/build_community_board_people.mjs --check
 *   node tools/build_community_board_people.mjs --input path/to/roster.html --observed-at ISO
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createHash } from "node:crypto";
import { COMMUNITY_BOARD_ACQUISITION_USER_AGENT } from "../site/community_board_source_adapters.mjs";
import {
  MANHATTAN_CB06_ROSTER_URL,
  buildCommunityBoardPeopleFromRosterCapture,
} from "../site/community_board_people_refresh.mjs";
import {
  boardIdFromDirectoryRow,
  buildCommunityBoardPeopleDirectory,
  canonicalCommunityBoardIds,
  directoryWebsite,
} from "../site/community_board_people_directory.mjs";
import { nycGovBoardMembersUrl, parseNycGovBoardMembersHtml } from "../site/community_board_roster_nycgov.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "site/data/community_board_people.json");
const DIRECTORY_URL = "https://data.cityofnewyork.us/resource/ruf7-3wgc.json?$limit=80";

function parseArgs(argv) {
  const args = {
    check: false,
    input: null,
    observedAt: null,
    sourceUrl: MANHATTAN_CB06_ROSTER_URL,
  };
  for (let i = 2; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === "--check") args.check = true;
    else if (key === "--input") {
      args.input = argv[++i];
    } else if (key === "--observed-at") {
      args.observedAt = argv[++i];
    } else if (key === "--source-url") {
      args.sourceUrl = argv[++i];
    } else {
      throw new Error(`unexpected argument: ${key}`);
    }
  }
  return args;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function stableStringify(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function sha256Text(text) {
  return createHash("sha256").update(text).digest("hex");
}

function hostKey(url) {
  try {
    return new URL(url).hostname.replace(/^www\d*\./i, "").toLowerCase();
  } catch {
    return "";
  }
}

function sameSite(left, right) {
  const a = hostKey(left);
  const b = hostKey(right);
  if (!a || !b) return false;
  if (a === b) return true;
  return a.endsWith("nyc.gov") && b.endsWith("nyc.gov");
}

function allowedLanding(requested, finalUrl) {
  if (sameSite(requested, finalUrl)) return true;
  try {
    return /(^|\.)nyc\.gov$/i.test(new URL(finalUrl).hostname);
  } catch {
    return false;
  }
}

function metaRefreshUrl(html, base) {
  const match = String(html || "").match(/http-equiv=["']refresh["'][^>]*\burl=([^"'\s>]+)/i)
    || String(html || "").match(/\burl=([^"'\s>]+)[^"']*["'][^>]*http-equiv=["']refresh["']/i);
  if (!match) return null;
  try {
    return new URL(match[1], base).href;
  } catch {
    return null;
  }
}

function sameHostMembersLink(pageUrl, html) {
  const candidates = [];
  for (const match of String(html || "").matchAll(/href=["']([^"']+)["']/gi)) {
    let href;
    try {
      href = new URL(match[1], pageUrl).href;
    } catch {
      continue;
    }
    if (!sameSite(href, pageUrl)) continue;
    if (/board-members|officers_members|executive-officers|\/members\/?(?:$|\?)|\/officers\/?(?:$|\?)/i.test(new URL(href).pathname)) candidates.push(href);
  }
  return candidates.find((href) => /board-members/i.test(href)) || candidates[0] || null;
}

async function fetchText(url) {
  // determinism-lint: allow network scheduled roster refresh reads publisher pages
  const response = await fetch(url, {
    headers: {
      "User-Agent": COMMUNITY_BOARD_ACQUISITION_USER_AGENT,
      Accept: "text/html,application/json",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(30000),
  });
  const text = await response.text();
  const finalUrl = response.url || url;
  const offHost = response.ok && !allowedLanding(url, finalUrl);
  return {
    url: offHost ? url : finalUrl,
    status: response.status,
    html: response.ok && !offHost ? text : "",
    contentSha256: sha256Text(offHost ? "" : text),
  };
}

async function fetchRosterPage(url) {
  let page = await fetchText(url);
  if (page.status === 200 && page.html) {
    const refresh = metaRefreshUrl(page.html, page.url);
    if (refresh && refresh !== page.url && sameSite(refresh, page.url)) {
      const next = await fetchText(refresh);
      if (next.status === 200 && next.html) page = next;
    }
    const membersUrl = nycGovBoardMembersUrl(page.url);
    if (membersUrl && !/\/about\/board-members\.page$/i.test(page.url)) {
      const roster = await fetchText(membersUrl);
      if (roster.status) page = roster;
    } else if (!parseNycGovBoardMembersHtml(page.html)) {
      let linked = sameHostMembersLink(page.url, page.html);
      if (!linked) {
        const about = [...String(page.html).matchAll(/href=["']([^"']+)["']/gi)]
          .map((match) => {
            try { return new URL(match[1], page.url).href; } catch { return null; }
          })
          .find((href) => href && sameSite(href, page.url) && /\/about\/?$/i.test(new URL(href).pathname));
        if (about && about !== page.url) {
          const aboutPage = await fetchText(about);
          if (aboutPage.status === 200 && aboutPage.html) {
            linked = sameHostMembersLink(aboutPage.url, aboutPage.html);
            if (!linked) page = aboutPage;
          }
        }
      }
      if (linked && linked !== page.url) {
        const roster = await fetchText(linked);
        if (roster.status) page = roster;
      }
    }
  }
  return page;
}

async function fetchDirectory() {
  const page = await fetchText(DIRECTORY_URL);
  if (page.status !== 200) throw new Error(`board directory fetch failed: ${page.status}`);
  const rows = JSON.parse(page.html);
  if (!Array.isArray(rows) || rows.length < 59) {
    throw new Error(`board directory returned ${Array.isArray(rows) ? rows.length : 0} rows`);
  }
  return rows;
}

async function mapPool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function run() {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => run()));
  return results;
}

function writeArtifact(artifact) {
  mkdirSync(dirname(OUT), { recursive: true });
  const temporary = `${OUT}.tmp`;
  // determinism-lint: allow write owning builder replaces the grounded people artifact after live reacquisition
  writeFileSync(temporary, stableStringify(artifact));
  renameSync(temporary, OUT);
}

function checkArtifact() {
  if (!existsSync(OUT)) {
    throw new Error("Missing site/data/community_board_people.json; rebuild first");
  }
  const existing = readJson(OUT);
  if (existing.schema !== "cityscroll.community_board_people.v1") throw new Error("people schema mismatch");
  const ids = canonicalCommunityBoardIds();
  if (existing.coverage?.boards_in_directory !== ids.length) {
    throw new Error("people directory coverage is not the 59 boards");
  }
  if ((existing.coverage?.boards_with_people || 0) < 20) {
    throw new Error("people coverage is below 20 boards");
  }
  const seen = new Set();
  for (const boardId of Object.keys(existing.boards || {})) {
    if (seen.has(boardId)) throw new Error(`duplicate board ${boardId}`);
    seen.add(boardId);
    const board = existing.boards[boardId];
    if (board.coverage_state === "unavailable" && (board.relationships || []).length) {
      throw new Error(`${boardId} is unavailable and also has relationships`);
    }
    for (const row of board.relationships || []) {
      const identity = `${boardId}:${row.publisher_person_id}`;
      if (row.publisher_person_id?.includes(boardId) && row.publisher_person_id.includes(":")) {
        throw new Error(`${boardId} published a person id that already embeds another board`);
      }
      if (!identity) throw new Error(`${boardId} has an empty person`);
    }
  }
}

async function acquirePages(directoryRows) {
  const targets = [];
  for (const row of directoryRows) {
    const boardId = boardIdFromDirectoryRow(row);
    if (!boardId) continue;
    const website = directoryWebsite(row);
    if (boardId === "manhattan-cb-06") {
      targets.push({ boardId, url: MANHATTAN_CB06_ROSTER_URL, wordpress: true });
    }
    const membersUrl = nycGovBoardMembersUrl(website);
    if (membersUrl) targets.push({ boardId, url: membersUrl, wordpress: false });
    else if (website && boardId !== "manhattan-cb-06") targets.push({ boardId, url: website, wordpress: false });
  }
  const fetched = await mapPool(targets, 6, async (target) => {
    try {
      const load = () => (target.wordpress ? fetchText(target.url) : fetchRosterPage(target.url));
      let page;
      try {
        page = await load();
      } catch (error) {
        await new Promise((resolve) => setTimeout(resolve, 400));
        page = await load();
      }
      return { ...target, ...page };
    } catch (error) {
      return { ...target, url: target.url, error };
    }
  });
  const pages = {};
  const wordpressCaptures = {};
  for (const page of fetched) {
    if (page.wordpress && page.status === 200 && page.html) {
      wordpressCaptures[page.boardId] = {
        html: page.html,
        sourceUrl: page.url,
        contentSha256: page.contentSha256,
      };
      continue;
    }
    // A failed reviewed-family fetch is evidence. Keep it unless a later
    // members-page response for the same board already classified the page.
    if (page.wordpress) {
      if (!pages[page.boardId]) pages[page.boardId] = page;
      continue;
    }
    pages[page.boardId] = page;
  }
  return { pages, wordpressCaptures };
}

export async function materializeCommunityBoardPeople(args = {}) {
  // determinism-lint: allow clock observation timestamp comes from the acquisition instant or an explicit override
  const observedAt = args.observedAt || new Date().toISOString();
  if (args.html != null || args.input) {
    const sourceUrl = args.sourceUrl || MANHATTAN_CB06_ROSTER_URL;
    const html = args.html != null ? String(args.html) : readFileSync(resolve(args.input), "utf8");
    return buildCommunityBoardPeopleFromRosterCapture({
      html,
      sourceUrl,
      observedAt,
      contentSha256: sha256Text(html),
    });
  }
  const directoryRows = args.directoryRows || await fetchDirectory();
  const acquired = args.pages
    ? { pages: args.pages, wordpressCaptures: args.wordpressCaptures || {} }
    : await acquirePages(directoryRows);
  return buildCommunityBoardPeopleDirectory({
    directoryRows,
    pages: acquired.pages,
    wordpressCaptures: acquired.wordpressCaptures,
    observedAt,
  });
}

async function main(argv = process.argv) {
  const args = parseArgs(argv);
  if (args.check) {
    checkArtifact();
    console.log("community board people check ok");
    return;
  }
  const artifact = await materializeCommunityBoardPeople(args);
  writeArtifact(artifact);
  console.log(`wrote ${OUT} observed_on=${artifact.observed_on} boards_with_people=${artifact.coverage?.boards_with_people ?? Object.keys(artifact.boards).length} unavailable=${artifact.coverage?.boards_unavailable ?? 0}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error?.stack || error);
    process.exitCode = 1;
  });
}
