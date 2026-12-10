import {
  associationsFromBoardNeighborhoodSource,
  mountBoardNeighborhoodDirectory,
} from "../board_neighborhood_directory.mjs";
import {
  createBoardExactAddressResolver,
  mountBoardExactAddress,
} from "../board_exact_address.mjs";
import {
  METRIC_KEYS,
  MONEY_COMPARISON_METRICS,
} from "../community_board_money_comparison.mjs";

const root = document.querySelector("[data-community-board-root]");

function readEmbeddedJson(id) {
  const el = document.getElementById(id);
  if (!el) return null;
  try {
    return JSON.parse(el.textContent || "null");
  } catch {
    return null;
  }
}

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderClientBoardDetailFromRow(boardId, rowEl, asOf) {
  const th = rowEl.querySelector("th");
  const cells = rowEl.querySelectorAll("td");
  const boardLink = th?.querySelector("a:not(.scorecard-homepage-link)");
  const name = (boardLink?.textContent || th?.childNodes[0]?.textContent || boardId).trim();
  const boardHref = boardLink?.getAttribute("href") || "";
  const boroughDistrict = (th?.querySelector("span")?.textContent || "").trim().replace(" · District ", " · Community District ");
  const homepageLink = th?.querySelector("a.scorecard-homepage-link");
  const homepageHref = homepageLink?.getAttribute("href") || "";
  const homepage = homepageHref
    ? `<a class="scorecard-homepage-link" href="${esc(homepageHref)}" target="_blank" rel="noopener noreferrer">Official homepage<span aria-hidden="true">↗</span></a>`
    : `<span class="scorecard-muted">Official homepage: not listed</span>`;
  const freshnessCell = cells[0];
  const rankText = freshnessCell?.querySelector("small")?.textContent?.trim() || "";
  const freshness = (freshnessCell?.childNodes[0]?.textContent || "").trim();
  const sourcesCell = cells[1];
  const sourcesHtml = sourcesCell?.querySelector(".scorecard-sources")?.innerHTML || "";
  const completeness = (sourcesCell?.querySelector(".scorecard-muted")?.textContent || "").trim();
  return `<article class="scorecard-detail-card" data-board-detail="${esc(boardId)}" hidden aria-labelledby="scorecard-detail-${esc(boardId)}">
    <p class="scorecard-kicker">Selected board</p>
    <h3 id="scorecard-detail-${esc(boardId)}">${esc(name)}</h3>
    <p class="scorecard-board-meta">${esc(boroughDistrict)}</p>
    <p class="scorecard-detail-links">${boardHref ? `<a href="${esc(boardHref)}">Open board profile</a>` : ""}${homepage}</p>
    <dl class="scorecard-metadata">
      <div><dt>Minutes freshness</dt><dd>${esc(freshness)}${rankText ? ` · ${esc(rankText)}` : ""}</dd></div>
      <div><dt>Scorecard as of</dt><dd>${esc(asOf || "Not measured")}</dd></div>
      <div><dt>Observed completeness</dt><dd>${esc(completeness)}</dd></div>
    </dl>
    <div class="scorecard-detail-sources">${sourcesHtml}</div>
  </article>`;
}

function moneyCurrency(value) {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 }).format(value);
}

function moneyCount(value) {
  return new Intl.NumberFormat("en-US").format(value);
}

function moneyDate(value) {
  const raw = String(value || "");
  return /^\d{8}$/.test(raw) ? `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6)}` : raw;
}

function moneyVintage(value) {
  if (!value) return "not provided";
  if (typeof value === "string") return value;
  if (value.payment_issue_date_through) return `posted through ${moneyDate(value.payment_issue_date_through)}`;
  return Object.entries(value).map(([key, item]) => `${key}: ${item}`).join("; ");
}

function moneyYearLabel(years, fallback = "year unavailable") {
  const values = (years || []).filter((year) => Number.isInteger(year));
  return values.length ? values.map((year) => `FY${year}`).join(" / ") : fallback;
}

function renderClientMoneyPanel(key, comparison) {
  const budgetYears = moneyYearLabel(comparison?.source_years?.budget);
  const spendingYears = moneyYearLabel(comparison?.source_years?.spending);
  const boundaryCopy = comparison?.year_alignment === "separate_source_years"
    ? `Adopted budget ${budgetYears}; payments ${spendingYears}. These source years are labeled separately and are not combined.`
    : `Both source facts are labeled ${budgetYears}. No combined ratio is calculated.`;
  const sourceLinks = [
    ["budget", "NYC Expense Budget"],
    ["spending", "Checkbook NYC"],
  ].map(([source, label]) => {
    const boundary = comparison?.boundaries?.[source] || {};
    const link = boundary.source_url ? `<a href="${esc(boundary.source_url)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>` : esc(label);
    const vintages = boundary.source_vintages?.length ? boundary.source_vintages.map(moneyVintage).join(" / ") : moneyVintage(boundary.source_vintage);
    return `<li>${link} · ${esc(vintages)} · observed ${esc(boundary.observed_at || "not provided")}</li>`;
  }).join("");
  const tableRows = (comparison?.rows || []).map((row) => `<tr data-money-row="${esc(row.board_id)}">
    <th scope="row"><a href="${esc(row.dossier_href)}">${esc(row.name || row.board_id)}</a><span>${esc(row.borough)} · District ${esc(row.district)}</span><small>${esc(row.source_year_label)}</small></th>
    ${METRIC_KEYS.map((metric) => {
      const def = MONEY_COMPARISON_METRICS[metric];
      const fact = row?.[def.source] || {};
      const value = row?.values?.[metric];
      const formatted = value == null ? "Unavailable" : def.format === "currency" ? moneyCurrency(value) : moneyCount(value);
      const state = fact.state_label || "Unavailable";
      return `<td data-money-cell="${esc(metric)}" data-sort-value="${value == null ? "" : esc(value)}" data-sort-missing="${value == null ? "true" : "false"}"><span>${esc(formatted)}</span>${value == null ? `<small>${esc(state)}</small>` : ""}</td>`;
    }).join("")}
  </tr>`).join("");
  const headers = METRIC_KEYS.map((metric) => {
    const def = MONEY_COMPARISON_METRICS[metric];
    const header = `${def.label} · ${moneyYearLabel(comparison?.source_years?.[def.source] || [])}`;
    return `<th scope="col" data-sort-heading="${esc(metric)}" aria-sort="none"><button type="button" data-money-sort="${esc(metric)}" aria-label="Sort by ${esc(def.label)}">${esc(header)}<span aria-hidden="true">↕</span></button></th>`;
  }).join("");
  return `<div class="scorecard-money-panel" data-money-comparison-panel="${esc(key)}" hidden>
    <p class="scorecard-money-boundary">${esc(boundaryCopy)}</p>
    <details class="scorecard-money-provenance"><summary>Source dates and coverage</summary><ul>${sourceLinks}</ul><p>${comparison.coverage.rows_with_budget} boards have an adopted-budget fact; ${comparison.coverage.rows_with_payments} have an accepted posted-payment fact. Missing or unestablished facts remain unavailable.</p></details>
    <div class="scorecard-table-wrap scorecard-money-table-wrap"><table class="scorecard-money-table" data-money-table><thead><tr><th scope="col">Board</th>${headers}</tr></thead><tbody>${tableRows}</tbody></table></div>
  </div>`;
}

if (root) {
  const paths = [...root.querySelectorAll("path[data-board-id]")];
  const detailPanel = root.querySelector(".scorecard-detail-panel");
  const details = [...root.querySelectorAll("[data-board-detail]")];
  const rows = [...root.querySelectorAll("tbody tr[id^='board-']")];
  const viewLinks = [...root.querySelectorAll("[data-scorecard-view]")];
  const mapLayerLinks = [...root.querySelectorAll("[data-scorecard-map-layer]")];
  const moneyMapOnly = root.querySelector("[data-money-map-only]");
  const moneyMapData = readEmbeddedJson("scorecard-money-map") || {};
  const deferredMoneyPanels = readEmbeddedJson("scorecard-money-panels") || {};
  const scorecardAsOf = root.dataset.scorecardAsOf || "Not measured";
  const moneyMapPaths = paths.filter((path) => Boolean(moneyMapData[path.dataset.boardId] || path.dataset.moneyProjection));
  const moneyMapFiscalSelect = root.querySelector("[data-money-map-fiscal-select]");
  const moneyFiscalSelect = root.querySelector("[data-money-fiscal-select]");
  const moneyComparisonRoot = root.querySelector("[data-money-comparison-root]");
  const moneyPanels = [...root.querySelectorAll("[data-money-comparison-panel]")];
  const defaultBoardId = root.dataset.selectedBoard || paths[0]?.dataset.boardId || "";
  let geographyLookupCache = null;
  let geographyLookupPromise = null;

  function ensureBoardDetail(boardId) {
    if (!boardId || !detailPanel) return null;
    const existing = details.find((candidate) => candidate.dataset.boardDetail === boardId);
    if (existing) return existing;
    const rowEl = rows.find((candidate) => candidate.id === `board-${boardId}`);
    if (!rowEl) return null;
    const template = document.createElement("template");
    template.innerHTML = renderClientBoardDetailFromRow(boardId, rowEl, scorecardAsOf);
    const article = template.content.firstElementChild;
    if (!article) return null;
    detailPanel.append(article);
    details.push(article);
    return article;
  }

  function ensureBoardDetails(boardIds) {
    for (const id of boardIds || []) ensureBoardDetail(id);
  }

  function ensureMoneyPanel(key) {
    const existing = moneyPanels.find((candidate) => candidate.dataset.moneyComparisonPanel === key);
    if (existing) return existing;
    const comparison = deferredMoneyPanels?.[key];
    if (!comparison || !moneyComparisonRoot) return null;
    const template = document.createElement("template");
    template.innerHTML = renderClientMoneyPanel(key, comparison);
    const panel = template.content.firstElementChild;
    if (!panel) return null;
    moneyComparisonRoot.append(panel);
    moneyPanels.push(panel);
    return panel;
  }

  function associationsFromEmbeddedOptions() {
    const select = root.querySelector("[data-board-neighborhood-select]");
    if (!select) return associationsFromBoardNeighborhoodSource({}, { loadFailed: true });
    const byNta = Object.create(null);
    const labels = Object.create(null);
    for (const option of select.querySelectorAll("option[data-nta-id]")) {
      const ntaId = option.dataset.ntaId;
      const boardIds = String(option.dataset.boardIds || "").split(/\s+/).filter(Boolean);
      labels[ntaId] = {
        id: ntaId,
        label: option.dataset.neighborhoodLabel || option.textContent || ntaId,
        subtype: option.closest("optgroup")?.label === "Special-use areas" ? "special_use" : "residential",
        borough: null,
      };
      byNta[ntaId] = boardIds.map((boardId) => ({
        nta_id: ntaId,
        board_id: boardId,
        district_id: null,
        pct_from: 0,
        pct_to: 0,
        subtype: labels[ntaId].subtype,
      }));
    }
    if (!Object.keys(byNta).length) {
      return associationsFromBoardNeighborhoodSource({}, { loadFailed: true });
    }
    return associationsFromBoardNeighborhoodSource({ by_nta: byNta, non_board_overlaps: [] }, { labels });
  }

  async function loadDirectoryAssociations() {
    try {
      const response = await fetch("/data/board_neighborhood_index.json", { credentials: "same-origin" });
      if (!response.ok) throw new Error(`association_http_${response.status}`);
      const index = await response.json();
      const embedded = associationsFromEmbeddedOptions();
      const boardNames = Object.fromEntries(
        rows.map((row) => {
          const id = row.id.replace(/^board-/, "");
          const name = row.querySelector("th a, th")?.textContent?.trim() || id;
          return [id, name.split("\n")[0].trim()];
        }),
      );
      return associationsFromBoardNeighborhoodSource(index, {
        labels: embedded.labels || {},
        boardNames,
      });
    } catch {
      return associationsFromBoardNeighborhoodSource({}, { loadFailed: true });
    }
  }

  const neighborhoodBinder = mountBoardNeighborhoodDirectory(root, {
    associations: associationsFromEmbeddedOptions(),
    fetchAssociations: loadDirectoryAssociations,
    ensureBoardDetails,
  });
  if (neighborhoodBinder && root.querySelector("[data-association-state='ready']")) {
    neighborhoodBinder.retryAssociations();
  }

  function boardNamesFromRows() {
    return Object.fromEntries(
      rows.map((row) => {
        const id = row.id.replace(/^board-/, "");
        const name = row.querySelector("th a, th")?.textContent?.trim() || id;
        return [id, name.split("\n")[0].trim()];
      }),
    );
  }

  async function loadGeographyLookup() {
    if (geographyLookupCache) return geographyLookupCache;
    geographyLookupPromise ||= fetch("/data/community_board_geography_lookup.json", {
      credentials: "same-origin",
    })
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error("geography_lookup_unavailable"))))
      .then((doc) => {
        geographyLookupCache = doc;
        return doc;
      })
      .catch(() => null);
    return geographyLookupPromise;
  }

  function applyExactBoardVisibility(boardId) {
    if (!boardId) return;
    ensureBoardDetail(boardId);
    for (const path of paths) {
      const visible = path.dataset.boardId === boardId;
      path.hidden = !visible;
      if (visible) path.setAttribute("data-neighborhood-filtered", "true");
      else path.removeAttribute("data-neighborhood-filtered");
    }
    for (const detail of details) {
      detail.hidden = detail.dataset.boardDetail !== boardId;
    }
    for (const row of rows) {
      const id = row.id.replace(/^board-/, "");
      row.hidden = id !== boardId;
      const classes = new Set(String(row.className || "").split(/\s+/).filter(Boolean));
      if (id === boardId) classes.add("is-neighborhood-match");
      else classes.delete("is-neighborhood-match");
      row.className = [...classes].join(" ");
    }
    selectBoard(boardId);
  }

  const exactAddressBinder = mountBoardExactAddress(root, {
    resolveAddress: async (query, options = {}) => {
      const geographyLookup = await loadGeographyLookup();
      const resolve = createBoardExactAddressResolver({
        geographyLookup,
        boardNames: boardNamesFromRows(),
      });
      return resolve(query, options);
    },
    boardNames: boardNamesFromRows(),
    onExactBoard: (result) => {
      if (result?.ok && result.board_id) applyExactBoardVisibility(result.board_id);
    },
    onClear: () => {
      const selection = neighborhoodBinder?.getSelection?.();
      if (selection?.ok && selection.selected) {
        neighborhoodBinder.selectGeo(selection.geo, { syncUrl: true });
      } else if (neighborhoodBinder) {
        neighborhoodBinder.selectGeo("", { syncUrl: true });
      }
    },
  });
  void exactAddressBinder;

  function moneyProjection(path, fiscalKey) {
    const embedded = moneyMapData[path.dataset.boardId];
    if (embedded) return embedded[fiscalKey] || {};
    try {
      return JSON.parse(path.dataset.moneyProjection || "{}")[fiscalKey] || {};
    } catch {
      return {};
    }
  }

  function setMoneyMetric(metric) {
    const fiscalKey = moneyMapFiscalSelect?.value || "latest";
    const label = root.querySelector("[data-money-map-label]");
    const button = root.querySelector(`[data-money-map-metric="${CSS.escape(metric)}"]`);
    for (const candidate of root.querySelectorAll("[data-money-map-metric]")) {
      const active = candidate === button;
      candidate.setAttribute("aria-pressed", String(active));
    }
    if (label && button) label.textContent = button.textContent;
    for (const path of moneyMapPaths) {
      const level = moneyProjection(path, fiscalKey).levels?.[metric];
      for (let index = 1; index <= 5; index += 1) path.classList.remove(`scorecard-money-level-${index}`);
      path.classList.toggle("scorecard-money-no-data", level == null);
      if (level != null) path.classList.add(`scorecard-money-level-${level}`);
      path.dataset.moneyMetric = metric;
      path.dataset.moneyFiscal = fiscalKey;
    }
  }

  function setMapLayer(mode) {
    const nextMode = mode === "money" && moneyMapPaths.length ? "money" : "sources";
    root.dataset.mapLayer = nextMode;
    for (const link of mapLayerLinks) {
      const active = link.dataset.scorecardMapLayer === nextMode;
      link.setAttribute("aria-pressed", String(active));
    }
    if (moneyMapOnly) moneyMapOnly.hidden = nextMode !== "money";
    setMoneyMetric(root.querySelector("[data-money-map-metric][aria-pressed='true']")?.dataset.moneyMapMetric || "adopted_budget");
  }

  function setMoneyFiscal(key) {
    const panel = ensureMoneyPanel(key);
    if (!panel) return;
    for (const candidate of moneyPanels) candidate.hidden = candidate !== panel;
    if (moneyFiscalSelect) moneyFiscalSelect.value = key;
    if (moneyMapFiscalSelect) moneyMapFiscalSelect.value = key;
    setMoneyMetric(root.querySelector("[data-money-map-metric][aria-pressed='true']")?.dataset.moneyMapMetric || "adopted_budget");
  }

  function sortMoneyTable(button) {
    const table = button.closest("table");
    const body = table?.querySelector("tbody");
    if (!body) return;
    const key = button.dataset.moneySort;
    const previous = table.dataset.sortKey === key ? table.dataset.sortDirection : null;
    const direction = previous === "ascending" ? "descending" : "ascending";
    const tableRows = [...body.querySelectorAll("[data-money-row]")];
    tableRows.sort((left, right) => {
      const leftCell = left.querySelector(`[data-money-cell="${CSS.escape(key)}"]`);
      const rightCell = right.querySelector(`[data-money-cell="${CSS.escape(key)}"]`);
      const leftMissing = leftCell?.dataset.sortMissing === "true";
      const rightMissing = rightCell?.dataset.sortMissing === "true";
      if (leftMissing !== rightMissing) return leftMissing ? 1 : -1;
      if (leftMissing && rightMissing) return left.dataset.moneyRow.localeCompare(right.dataset.moneyRow);
      const difference = Number(leftCell.dataset.sortValue) - Number(rightCell.dataset.sortValue);
      return (difference || left.dataset.moneyRow.localeCompare(right.dataset.moneyRow)) * (direction === "ascending" ? 1 : -1);
    });
    tableRows.forEach((row) => body.append(row));
    table.dataset.sortKey = key;
    table.dataset.sortDirection = direction;
    for (const heading of table.querySelectorAll("[data-sort-heading]")) {
      heading.setAttribute("aria-sort", heading.dataset.sortHeading === key ? direction : "none");
    }
  }

  function selectBoard(boardId, { focus = false } = {}) {
    const path = paths.find((candidate) => candidate.dataset.boardId === boardId);
    if (!path || path.hidden) return;
    ensureBoardDetail(boardId);
    root.dataset.selectedBoard = boardId;
    for (const candidate of paths) {
      const selected = candidate === path;
      candidate.classList.toggle("is-selected", selected);
      candidate.setAttribute("aria-pressed", String(selected));
    }
    for (const detail of details) detail.hidden = detail.dataset.boardDetail !== boardId;
    for (const row of rows) row.classList.toggle("is-selected", row.id === `board-${boardId}`);
    if (focus) path.focus({ preventScroll: true });
    const nextHash = `#board-${boardId}`;
    if (window.location.hash !== nextHash) {
      const url = new URL(window.location.href);
      url.hash = nextHash;
      window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
    }
  }

  function setView(mode) {
    const nextMode = mode === "table" ? "table" : "map";
    root.dataset.activeView = nextMode;
    for (const link of viewLinks) {
      const active = link.dataset.scorecardView === nextMode;
      link.classList.toggle("is-active", active);
      if (active) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
    for (const panel of root.querySelectorAll("[data-view-panel]")) {
      panel.hidden = panel.dataset.viewPanel !== nextMode;
    }
  }

  for (const path of paths) {
    path.addEventListener("click", () => selectBoard(path.dataset.boardId));
    path.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      selectBoard(path.dataset.boardId, { focus: true });
    });
  }
  for (const link of viewLinks) {
    link.addEventListener("click", (event) => {
      event.preventDefault();
      setView(link.dataset.scorecardView);
    });
  }
  for (const link of mapLayerLinks) link.addEventListener("click", () => setMapLayer(link.dataset.scorecardMapLayer));
  for (const button of root.querySelectorAll("[data-money-map-metric]")) {
    button.addEventListener("click", () => setMoneyMetric(button.dataset.moneyMapMetric));
  }
  if (moneyMapFiscalSelect) moneyMapFiscalSelect.addEventListener("change", () => setMoneyFiscal(moneyMapFiscalSelect.value));
  if (moneyFiscalSelect) moneyFiscalSelect.addEventListener("change", () => setMoneyFiscal(moneyFiscalSelect.value));
  if (moneyComparisonRoot) {
    moneyComparisonRoot.addEventListener("click", (event) => {
      const button = event.target?.closest?.("[data-money-sort]");
      if (button) sortMoneyTable(button);
    });
  }

  const hashBoard = window.location.hash.match(/^#board-(.+)$/)?.[1] || "";
  const hashPath = paths.find((path) => path.dataset.boardId === hashBoard && !path.hidden);
  selectBoard(hashPath ? hashBoard : (paths.find((path) => !path.hidden)?.dataset.boardId || defaultBoardId));
  setView("map");
  setMapLayer("sources");
  if (moneyFiscalSelect) setMoneyFiscal(moneyFiscalSelect.value);
}
