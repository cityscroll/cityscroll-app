// The crossings grid on the Leads front page against the lead file it is made from.
//
// One side is the published file, read as plain JSON: the 36 pairs of record
// kinds, the leads that read each pair, and the crossings the file plans. The
// other is the page the edge serves, and the page each square links to. Every
// square, every link and every row a link returns is compared with the file.
//
//   node --require ./tools/test_network.cjs test/helpers/leads_crossings_grid_replay.mjs [--write]

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import { decode, LEADS_PATH, page, readPage, readPinned, sha256, slugOf } from "./leads_front_page_replay.mjs";

const root = new URL("../../", import.meta.url);
export const GRID_RECEIPT_PATH = "test/fixtures/leads/crossings-grid-replay-receipt.json";
const COMMAND = "node --require ./tools/test_network.cjs test/helpers/leads_crossings_grid_replay.mjs";
const PLANNED_WORDS = "Not read together yet";
const LIMITS = "The replay establishes, for the lead file frozen here, that the grid has 36 squares in row order, that each filled square's count is the number of leads its link shows, that the squares hold every lead exactly once, that links and buttons come row by row in the page's own order with no tab index changing it, and that the list for narrow screens holds the same squares, most leads first. It does not establish that the lead file is right, that a later lead file renders the same, how the grid looks, that a browser moves focus in that order, that the list fits a 360 pixel screen without scrolling sideways, or that the live address answers. The last three are read in a browser.";

const FOCUSABLE = /<(?:a|button|input|select|textarea|summary)\b|\btabindex=/;

/** The grid and the narrow-screen list a served page prints, read back out of its markup. */
export function readGrid(html) {
  const table = /<table class="leads-grid"[^>]*>([\s\S]*?)<\/table>/.exec(html)?.[1] ?? "";
  const columns = [...table.matchAll(/<th scope="col">([^<]*)<\/th>/g)].map((match) => decode(match[1]));
  const rows = [...table.matchAll(/<tr><th scope="row">([^<]*)<\/th>([\s\S]*?)<\/tr>/g)].map(([, kind, body]) => ({
    kind: decode(kind),
    cells: [...body.matchAll(/<td([^>]*)>([\s\S]*?)<\/td>/g)].map(([, attributes, inner], column) => {
      const link = /^<a class="leads-square leads-square-(\d)" href="([^"]+)" data-leads-cross="([^"]+)"( aria-current="true")?>([\s\S]*)<\/a>$/.exec(inner);
      const plan = /^<button type="button" class="leads-plan" data-leads-plan aria-describedby="([^"]+)">([\s\S]*?)<\/button><span class="leads-plan-tip[^"]*" role="tooltip" id="([^"]+)">([\s\S]*?)<\/span>$/.exec(inner);
      return {
        column,
        square: /data-crossing="([^"]+)"/.exec(attributes)?.[1] ?? null,
        count: Number(/data-crossing-count="(\d+)"/.exec(attributes)?.[1] ?? 0),
        planned: /data-crossing-planned/.test(attributes),
        inner,
        focusable: FOCUSABLE.test(inner),
        tabindex: /\btabindex=/.test(inner),
        link: link && { shade: Number(link[1]), href: decode(link[2]), cross: link[3], current: Boolean(link[4]), name: decode(link[5]), printed: /<b>([^<]*)<\/b>/.exec(link[5])?.[1] },
        plan: plan && { name: decode(plan[2]), described_by: plan[1], tip_id: plan[3], sentence: decode(plan[4]) },
      };
    }),
  }));
  const list = /<ol class="leads-crossings"[^>]*>([\s\S]*?)<\/ol>/.exec(html)?.[1] ?? "";
  const items = [...list.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/g)].map(([whole, inner]) => {
    const link = /^<a class="leads-crossing" href="([^"]+)" data-leads-cross="([^"]+)" data-crossing-count="(\d+)"( aria-current="true")? aria-label="([^"]+)">([\s\S]*)<\/a>$/.exec(inner);
    // The link's name is its label, and the words printed in it are the same words without the comma.
    if (link) return { href: decode(link[1]), cross: link[2], count: Number(link[3]), current: Boolean(link[4]), name: decode(link[5]), printed: decode(link[6]) };
    return {
      planned: /data-crossing-planned="([^"]+)"/.exec(whole)?.[1] ?? null,
      name: decode(/<b>([^<]*)<\/b>/.exec(inner)?.[1] ?? ""),
      words: decode(/<span class="leads-crossing-state[^"]*">([^<]*)<\/span>/.exec(inner)?.[1] ?? ""),
      sentence: decode(/<span class="leads-crossing-would">([\s\S]*?)<\/span>/.exec(inner)?.[1] ?? ""),
      focusable: FOCUSABLE.test(inner),
    };
  });
  return { columns, rows, items };
}

/** The 36 squares as the file gives them, row by row, without the page's own code. */
export function squaresOfFile(document) {
  const kinds = document.record_kinds;
  const leads = Object.values(document.leads);
  const same = ([a, b], [c, d]) => (a === c && b === d) || (a === d && b === c);
  const squares = [];
  for (const [row, rowKind] of kinds.entries()) {
    for (let column = row; column < kinds.length; column += 1) {
      const pair = [rowKind, kinds[column]];
      const reading = leads.filter((lead) => same(lead.record_kinds, pair));
      const plan = document.crossings_planned.find((crossing) => same([crossing.a, crossing.b], pair));
      const [first, second] = reading[0]?.record_kinds ?? (plan ? [plan.a, plan.b] : pair);
      squares.push({
        row, column, pair,
        slug: `${slugOf(first)},${slugOf(second)}`,
        name: first === second ? `${first} only` : `${first} and ${second}`,
        leads: reading.map((lead) => lead.slug),
        // A pair with leads is read together already, so its square is filled even when the file plans more.
        would_show: reading.length === 0 && plan ? plan.would_show : null,
      });
    }
  }
  return squares;
}

/**
 * Compares the grid, and the page behind every filled square, with the file.
 * `served` is the file the page is made from; it differs from `text` only in a control that must fail.
 */
export async function compareLeadsCrossingsGrid(text, { served = text } = {}) {
  const document = JSON.parse(text);
  const kinds = document.record_kinds;
  const leads = Object.values(document.leads);
  const expected = squaresOfFile(document);
  const differences = [];
  const examples = [];
  let compared = 0;
  const check = (view, what, onPage, inFile) => {
    compared += 1;
    if (JSON.stringify(onPage) !== JSON.stringify(inFile)) differences.push({ view, what, page: onPage, file: inFile });
    else if (examples.length < 4 && /^(?:rows the link returns|planned square)/.test(what)) examples.push({ view, what, page: onPage, file: inFile });
  };

  const whole = await page(served, "");
  const grid = readGrid(whole.html);
  check("/leads/", "status", whole.status, 200);
  check("/leads/", "column headers", grid.columns, kinds);
  check("/leads/", "row headers", grid.rows.map((row) => row.kind), kinds);
  // Each row holds eight cells. The ones left of the diagonal are empty and are not squares.
  check("/leads/", "cells in each row", grid.rows.map((row) => row.cells.length), kinds.map(() => kinds.length));
  check("/leads/", "cells left of the diagonal", grid.rows.flatMap((row, at) => row.cells.slice(0, at)).filter((cell) => cell.square || cell.inner).length, 0);
  const squares = grid.rows.flatMap((row, at) => row.cells.slice(at).map((cell) => ({ ...cell, row: at })));
  check("/leads/", "number of squares", squares.length, 36);
  check("/leads/", "squares, row by row", squares.map((cell) => [cell.row, cell.column, cell.square]), expected.map((square) => [square.row, square.column, square.slug]));

  const returned = [];
  for (const [index, square] of expected.entries()) {
    const cell = squares[index] ?? {};
    const label = `${square.pair[0]} × ${square.pair[1]}`;
    const count = square.leads.length;
    if (count) {
      const href = `/leads/?cross=${square.slug}&show=all#leads`;
      check("/leads/", `filled square ${label}`, [cell.count, cell.planned, cell.link?.printed, cell.link?.shade], [count, false, String(count), Math.min(count, 3)]);
      check("/leads/", `link name of ${label}`, cell.link?.name, `${square.name}, ${count} ${count === 1 ? "lead" : "leads"}`);
      check("/leads/", `link of ${label}`, [cell.link?.href, cell.link?.cross], [href, square.slug]);
      // The other side of the square: the page its link returns.
      const search = (cell.link?.href ?? href).replace(/^\/leads\//, "").replace(/#.*$/, "");
      const answer = await page(served, search);
      const shown = readPage(answer.html).rows.filter((row) => row.visible).map((row) => row.slug);
      returned.push(...shown);
      check(`/leads/${search}`, `rows the link returns for ${label}`, [answer.status, shown.length, shown], [200, cell.count, square.leads]);
      const there = readGrid(answer.html);
      const current = [...there.rows.flatMap((row) => row.cells), ...there.items].filter((entry) => entry.link?.current || entry.current).map((entry) => entry.link?.cross ?? entry.cross);
      check(`/leads/${search}`, `square marked as chosen for ${label}`, current, [square.slug, square.slug]);
    } else if (square.would_show) {
      check("/leads/", `planned square ${label}`, [cell.count, cell.planned, cell.link, cell.plan?.name, cell.plan?.sentence], [0, true, null, `${square.name}: ${PLANNED_WORDS}`, square.would_show]);
      check("/leads/", `planned square ${label} names its sentence`, cell.plan?.described_by, cell.plan?.tip_id);
    } else {
      check("/leads/", `empty square ${label}`, [cell.count, cell.planned, cell.inner, cell.focusable], [0, false, "", false]);
    }
  }
  check("/leads/", "sum of the counts in the squares", squares.reduce((sum, cell) => sum + cell.count, 0), leads.length);
  check("/leads/", "every lead is returned by exactly one square", [...returned].sort(), leads.map((lead) => lead.slug).sort());
  for (const crossing of document.crossings_planned) {
    const square = expected.find(({ pair: [a, b] }) => (a === crossing.a && b === crossing.b) || (a === crossing.b && b === crossing.a));
    check("/leads/", `planned crossing ${crossing.a} × ${crossing.b} is a hatched square or already has leads`, Boolean(square && (square.would_show === crossing.would_show || square.leads.length > 0)), true);
  }

  // Keyboard order is the page's own order: nothing in the grid carries a tab index.
  const stops = squares.filter((cell) => cell.focusable);
  check("/leads/", "squares a keyboard stops at", stops.map((cell) => cell.square), expected.filter((square) => square.leads.length || square.would_show).map((square) => square.slug));
  check("/leads/", "keyboard order is row by row", stops.map((cell) => cell.row * kinds.length + cell.column), stops.map((cell) => cell.row * kinds.length + cell.column).sort((a, b) => a - b));
  check("/leads/", "tab indexes in the grid", squares.filter((cell) => cell.tabindex).length, 0);

  // Under 700 pixels: the filled crossings with the most leads first, then the planned ones.
  const filled = expected.filter((square) => square.leads.length).sort((a, b) => b.leads.length - a.leads.length);
  const planned = expected.filter((square) => square.would_show);
  check("/leads/", "list for narrow screens: filled crossings by count", grid.items.slice(0, filled.length).map((item) => [item.name, item.count, item.href]),
    filled.map((square) => [`${square.name}, ${square.leads.length} ${square.leads.length === 1 ? "lead" : "leads"}`, square.leads.length, `/leads/?cross=${square.slug}&show=all#leads`]));
  check("/leads/", "list for narrow screens: each link prints its name", grid.items.slice(0, filled.length).map((item) => item.printed), grid.items.slice(0, filled.length).map((item) => item.name.replace(",", "")));
  check("/leads/", "list for narrow screens: then the planned crossings", grid.items.slice(filled.length).map((item) => [item.planned, item.name, item.words, item.sentence, item.focusable]),
    planned.map((square) => [square.slug, square.name, PLANNED_WORDS, square.would_show, false]));
  check("/leads/", "the grid and the list switch at 700 pixels", /@media\(max-width:699\.98px\)\{\s*\.leads-grid,\.leads-legend\{display:none\}\s*\.leads-crossings\{display:block\}\s*\}/.test(whole.html) && /\.leads-crossings\{display:none[;}]/.test(whole.html), true);

  return {
    squares: squares.length,
    filled: filled.length,
    planned: planned.length,
    empty: expected.length - filled.length - planned.length,
    leads: leads.length,
    items_compared: compared,
    differences,
    examples,
  };
}

/** Runs the comparison on the input a receipt froze. Null when that input cannot be read here. */
export async function replayGrid(receipt) {
  const text = readPinned(receipt.inputs.leads);
  if (text === null) return null;
  const start = performance.now();
  const result = await compareLeadsCrossingsGrid(text);
  return { ...result, elapsed_ms: Number((performance.now() - start).toFixed(1)), verdict: result.differences.length ? "fail" : "pass" };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const bytes = readFileSync(new URL(LEADS_PATH, root));
  const write = process.argv.includes("--write");
  const receiptFile = new URL(GRID_RECEIPT_PATH, root);
  const inputs = write
    ? { leads: { path: LEADS_PATH, revision: execFileSync("git", ["log", "-1", "--format=%H", "--", LEADS_PATH], { cwd: fileURLToPath(root), encoding: "utf8" }).trim(), bytes: bytes.length, sha256: sha256(bytes) } }
    : JSON.parse(readFileSync(receiptFile, "utf8")).inputs;
  const result = await replayGrid({ inputs });
  if (result === null) throw new Error(`The pinned input cannot be read: ${inputs.leads.path} at ${inputs.leads.revision}`);
  const receipt = {
    command: COMMAND,
    inputs,
    comparison: "Read the lead file as plain JSON and work out the 36 pairs of record kinds, the leads that read each pair and the planned crossings. Serve the Leads front page from the same bytes, read its grid and its list for narrow screens, then serve the address each filled square links to and read the leads it shows. Compare each square's state, count, link and name, the leads each link returns, the planned sentences, the order a keyboard meets the squares, and the order of the list.",
    squares: result.squares,
    filled: result.filled,
    planned: result.planned,
    empty: result.empty,
    leads: result.leads,
    items_compared: result.items_compared,
    item_unit: "one square's state, name, link, returned leads or order, each checked against the lead file",
    differences: result.differences,
    examples: result.examples,
    elapsed_ms: result.elapsed_ms,
    verdict: result.verdict,
    limits: LIMITS,
  };
  if (write) writeFileSync(receiptFile, `${JSON.stringify(receipt, null, 2)}\n`);
  console.log(JSON.stringify(receipt, null, 2));
  if (result.differences.length) process.exitCode = 1;
}
