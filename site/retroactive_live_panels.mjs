// Live oversight panels moved onto /leads/retroactive-registration unchanged:
// proposed contracts already past their start date while public comment is
// still open, and pending-registration / contract-stage clock percentiles.

export const PROPOSED_RETROACTIVE_ENDPOINT = "https://api.cityscroll.org/procurement/oversight/proposed-retroactive";
export const CONTRACT_CLOCK_ENDPOINT = "https://api.cityscroll.org/procurement/oversight/contract-clock";

export const RETROACTIVE_PANELS_STYLE = `
.lead-live-panel .oversight-figures{margin:14px 0 0;border-top:1px solid var(--rule)}
.lead-live-panel .oversight-figures div{display:flex;justify-content:space-between;gap:18px;padding:8px 0;border-bottom:1px solid var(--rule)}
.lead-live-panel .oversight-figures dt{color:var(--ink-soft);flex:1 1 55%}
.lead-live-panel .oversight-figures dd{margin:0;flex:1 1 45%;text-align:right;font-weight:600;font-variant-numeric:tabular-nums}
.lead-live-panel .oversight-scroll{margin-top:14px;max-width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch;border:1px solid var(--rule);border-radius:10px;background:var(--paper)}
.lead-live-panel .oversight-table{width:100%;min-width:560px;border-collapse:collapse;font-size:.88rem;line-height:1.45}
.lead-live-panel .oversight-table caption{text-align:left;font:500 .8rem/1.45 var(--ui);color:var(--muted);padding:10px 12px 6px}
.lead-live-panel .oversight-table th,.lead-live-panel .oversight-table td{text-align:left;vertical-align:top;padding:9px 10px;border-bottom:1px solid var(--rule)}
.lead-live-panel .oversight-table thead th{background:var(--paper-2);font:600 .75rem/1.3 var(--ui);color:var(--muted)}
.lead-live-panel .oversight-table .num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.lead-live-panel .proposed-retro-filters{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px}
.lead-live-panel .proposed-retro-filters button{min-height:36px;padding:5px 12px;border:1px solid var(--rule-strong);border-radius:999px;background:var(--paper);color:var(--ink-soft);font:500 .85rem/1.3 var(--ui);cursor:pointer}
.lead-live-panel .proposed-retro-filters button[aria-pressed="true"]{background:var(--color-brand);border-color:var(--color-brand);color:var(--card)}
`;

export const PROPOSED_RETROACTIVE_CLIENT = `
(function () {
  var root = document.getElementById("proposed-contracts-already-started");
  if (!root) return;
  var endpoint = root.getAttribute("data-endpoint");
  var filter = "all";

  function money(value) {
    if (value == null || value !== value) return "—";
    var rounded = Math.round(value);
    var sign = rounded < 0 ? "-" : "";
    var digits = String(Math.abs(rounded));
    var grouped = "";
    while (digits.length > 3) {
      grouped = "," + digits.slice(-3) + grouped;
      digits = digits.slice(0, -3);
    }
    return sign + "$" + digits + grouped;
  }

  function text(value) {
    return String(value == null ? "" : value).replace(/[&<>"]/g, function (ch) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch];
    });
  }

  function dayLabel(iso) {
    var parts = String(iso || "").split("-");
    if (parts.length !== 3) return "—";
    var months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    var month = months[Number(parts[1]) - 1];
    if (!month) return "—";
    return month + " " + Number(parts[2]) + ", " + parts[0];
  }

  function openRows(payload) {
    var today = payload && payload.asOf;
    var rows = (payload && payload.contracts) || [];
    return rows.filter(function (row) {
      if (!row || !row.proposedStart || !row.commentCloses || !row.requestId) return false;
      if (row.commentCloses < today) return false;
      if (!(row.proposedStart < today)) return false;
      return true;
    });
  }

  function counts(rows) {
    var standard = 0;
    var discretionary = 0;
    var agencies = {};
    rows.forEach(function (row) {
      var discretionaryRow = row.procurementClass === "council_discretionary";
      if (discretionaryRow) discretionary += 1;
      else standard += 1;
      var name = row.agency || "Agency not named";
      var bucket = agencies[name] || { agency: name, standard: 0, councilDiscretionary: 0 };
      if (discretionaryRow) bucket.councilDiscretionary += 1;
      else bucket.standard += 1;
      agencies[name] = bucket;
    });
    var agencyRows = Object.keys(agencies).map(function (name) { return agencies[name]; });
    agencyRows.sort(function (a, b) {
      return (b.standard + b.councilDiscretionary) - (a.standard + a.councilDiscretionary) || a.agency.localeCompare(b.agency);
    });
    return { open: rows.length, standard: standard, councilDiscretionary: discretionary, agencies: agencyRows };
  }

  function shown(rows) {
    if (filter === "standard") return rows.filter(function (row) { return row.procurementClass !== "council_discretionary"; });
    if (filter === "council_discretionary") return rows.filter(function (row) { return row.procurementClass === "council_discretionary"; });
    return rows;
  }

  function button(id, label, pressed) {
    return '<button type="button" data-filter="' + id + '" aria-pressed="' + (pressed ? "true" : "false") + '">' + label + "</button>";
  }

  function paint(payload) {
    var live = root.querySelector("[data-proposed-retroactive-live]");
    var note = root.querySelector("[data-proposed-retroactive-status]");
    if (!live || !note) return;
    if (!payload || payload.ok === false) {
      note.hidden = false;
      note.textContent = "The current list is not available right now.";
      live.hidden = true;
      live.innerHTML = "";
      return;
    }
    var rows = openRows(payload);
    var summary = counts(rows);
    var visible = shown(rows);
    note.hidden = true;
    live.hidden = false;
    var agencyBody = summary.agencies.map(function (row) {
      return "<tr><th scope=\\"row\\">" + text(row.agency) + "</th><td class=\\"num\\">" + row.standard + "</td><td class=\\"num\\">" + row.councilDiscretionary + "</td><td class=\\"num\\">" + (row.standard + row.councilDiscretionary) + "</td></tr>";
    }).reduce(function (html, row) { return html + row; }, "");
    if (!agencyBody) agencyBody = '<tr><td colspan="4">No agency has an open comment window on a contract whose start date has passed.</td></tr>';
    var body = visible.map(function (row) {
      var kind = row.procurementClass === "council_discretionary" ? "Council discretionary" : "Standard procurement";
      var purpose = text(row.purpose || "Purpose not stated");
      if (row.epin) purpose += "<br><span>E-PIN " + text(row.epin) + "</span>";
      return "<tr data-procurement-class=\\"" + text(row.procurementClass || "standard") + "\\"><td>" + text(row.agency) + "<br><span>" + kind + "</span></td><td>" + text(row.contractor) + "</td><td>" + purpose + "</td><td class=\\"num\\">" + money(row.maxValue) + "</td><td>" + dayLabel(row.proposedStart) + "</td><td>" + dayLabel(row.commentCloses) + "</td><td class=\\"num\\">" + row.daysRetroactive + "</td><td><a href=\\"" + text(row.noticePath || ("/notices/" + encodeURIComponent(row.requestId) + "/")) + "\\">Notice</a></td></tr>";
    }).reduce(function (html, row) { return html + row; }, "");
    if (!body) body = '<tr><td colspan="8">No proposed contract with a start date already past is still open for comment.</td></tr>';
    live.innerHTML = ''
      + '<div class="oversight-figures" aria-label="Citywide counts"><div><dt>Open for comment</dt><dd>' + summary.open + '</dd></div><div><dt>Standard procurements</dt><dd>' + summary.standard + '</dd></div><div><dt>Council discretionary</dt><dd>' + summary.councilDiscretionary + '</dd></div></div>'
      + '<div class="oversight-scroll"><table class="oversight-table"><caption>Open comment windows by agency. Standard procurements are counted apart from Council and borough discretionary line-item appropriations.</caption><thead><tr><th scope="col">Agency</th><th scope="col">Standard procurements</th><th scope="col">Council discretionary</th><th scope="col">Open</th></tr></thead><tbody>' + agencyBody + '</tbody></table></div>'
      + '<div class="proposed-retro-filters" role="group" aria-label="Which contracts to list">' + button("all", "All", filter === "all") + button("standard", "Standard procurements only", filter === "standard") + button("council_discretionary", "Council discretionary", filter === "council_discretionary") + "</div>"
      + '<div class="oversight-scroll"><table class="oversight-table"><caption>Proposed contracts whose start date has passed and whose comment period is still open.</caption><thead><tr><th scope="col">Agency</th><th scope="col">Contractor</th><th scope="col">Purpose and E-PIN</th><th scope="col">Max value</th><th scope="col">Proposed start</th><th scope="col">Comment closes</th><th scope="col">Days retroactive</th><th scope="col">Notice</th></tr></thead><tbody>' + body + '</tbody></table></div>';
    live.querySelectorAll("button[data-filter]").forEach(function (control) {
      control.addEventListener("click", function () {
        filter = control.getAttribute("data-filter") || "all";
        paint(payload);
      });
    });
  }

  root.paintProposedRetroactive = paint;
  fetch(endpoint, { headers: { Accept: "application/json" } }).then(function (response) {
    if (!response.ok) throw new Error("unavailable");
    return response.json();
  }).then(paint).catch(function () { paint({ ok: false }); });
})();
`;

export const CONTRACT_CLOCK_CLIENT = `
(function () {
  var root = document.getElementById("contract-stage-clock");
  if (!root) return;
  var endpoint = root.getAttribute("data-endpoint");

  function text(value) {
    return String(value == null ? "" : value).replace(/[&<>"]/g, function (ch) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch];
    });
  }

  function money(value) {
    if (value == null || value !== value) return "—";
    var rounded = Math.round(value);
    var sign = rounded < 0 ? "-" : "";
    var digits = String(Math.abs(rounded));
    var grouped = "";
    while (digits.length > 3) {
      grouped = "," + digits.slice(-3) + grouped;
      digits = digits.slice(0, -3);
    }
    return sign + "$" + digits + grouped;
  }

  function dayLabel(iso) {
    var parts = String(iso || "").split("-");
    if (parts.length !== 3) return "—";
    var months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    var month = months[Number(parts[1]) - 1];
    if (!month) return "—";
    return month + " " + Number(parts[2]) + ", " + parts[0];
  }

  function days(value) {
    return value == null || value !== value ? "—" : String(value);
  }

  function kind(stratum) {
    if (stratum === "discretionary" || stratum === "council_or_borough_discretionary") return "Discretionary";
    if (stratum === "pool" || stratum === "master_agreement_pool") return "Pool control";
    return "Standard contract";
  }

  function amountOf(row) {
    if (row.amountUsd != null) return row.amountUsd;
    if (row.current_amount_usd == null || row.current_amount_usd === "") return null;
    var number = Number(String(row.current_amount_usd).replace(/[$,]/g, ""));
    return number === number ? number : null;
  }

  function stageLabel(stage) {
    if (stage.label) return stage.label;
    var labels = {
      solicitation_open_window: "Solicitation open",
      solicitation_close_to_comment_or_award: "Award / public comment",
      comment_or_award_to_pending_receipt: "Comptroller pending",
      pending_receipt_to_registration: "Registered",
      start_date_to_registration: "Start date to registration"
    };
    return labels[stage.id] || stage.statutory_name || stage.id || "Stage";
  }

  function contractsOf(pending) {
    if (pending.contracts && pending.contracts.length) return pending.contracts;
    var strata = pending.byStratum || {};
    var names = ["standard", "council_or_borough_discretionary", "master_agreement_pool"];
    var rows = [];
    names.forEach(function (name) {
      var top = (strata[name] && strata[name].top) || [];
      top.forEach(function (row) {
        if (!row) return;
        rows.push({
          pin: row.pin,
          agency: row.agency,
          vendor: row.vendor,
          amountUsd: amountOf(row),
          startDate: row.start_date || row.startDate,
          daysPastStart: row.days_past_start != null ? row.days_past_start : row.daysPastStart,
          stratum: row.stratum || name,
          checkbookUrl: row.checkbookUrl || (row.contract_id || row.pin ? "https://www.checkbooknyc.com/smart_search/citywide?search_term=" + encodeURIComponent(row.contract_id || row.pin) : ""),
          epinUrl: row.epinUrl || (row.pin ? "/browse/contracts/?q=" + encodeURIComponent(row.pin) : "")
        });
      });
    });
    rows.sort(function (a, b) {
      return (b.amountUsd || 0) - (a.amountUsd || 0) || (b.daysPastStart || 0) - (a.daysPastStart || 0);
    });
    return rows.slice(0, 25);
  }

  function agenciesOf(pending) {
    if (pending.agencies && pending.agencies.length) return pending.agencies;
    var strata = pending.byStratum || {};
    var order = [
      ["standard", "standard"],
      ["council_or_borough_discretionary", "discretionary"],
      ["master_agreement_pool", "pool"]
    ];
    var seen = {};
    var list = [];
    order.forEach(function (pair) {
      var rows = (strata[pair[0]] && strata[pair[0]].by_agency) || [];
      rows.forEach(function (row) {
        var name = row.agency || "Agency not named";
        if (!seen[name]) {
          seen[name] = { agency: name, standard: 0, discretionary: 0, pool: 0 };
          list.push(seen[name]);
        }
        seen[name][pair[1]] += row.count || 0;
      });
    });
    return list;
  }

  function paint(payload) {
    var live = root.querySelector("[data-contract-clock-live]");
    var note = root.querySelector("[data-contract-clock-status]");
    if (!live || !note) return;
    if (!payload || payload.ok === false || !payload.pendingPastStart) {
      note.hidden = false;
      note.textContent = "The contract clock is not available right now.";
      live.hidden = true;
      live.innerHTML = "";
      return;
    }
    var pending = payload.pendingPastStart;
    var city = pending.citywide || {};
    var agencies = agenciesOf(pending);
    var contracts = contractsOf(pending);
    var stages = (payload.stages || []).map(function (stage) {
      return {
        label: stageLabel(stage),
        medianDays: stage.medianDays != null ? stage.medianDays : stage.p50,
        p75Days: stage.p75Days != null ? stage.p75Days : stage.p75,
        p90Days: stage.p90Days != null ? stage.p90Days : stage.p90,
        benchmarkDays: stage.benchmarkDays != null ? stage.benchmarkDays : stage.coge_benchmark_days,
        matched: stage.matched != null ? stage.matched : stage.count
      };
    });
    note.hidden = true;
    live.hidden = false;
    var agencyBody = agencies.map(function (row) {
      var total = (row.standard || 0) + (row.discretionary || 0) + (row.pool || 0);
      return "<tr><th scope=\\"row\\">" + text(row.agency) + "</th><td class=\\"num\\">" + (row.standard || 0) + "</td><td class=\\"num\\">" + (row.discretionary || 0) + "</td><td class=\\"num\\">" + (row.pool || 0) + "</td><td class=\\"num\\">" + total + "</td></tr>";
    }).join("");
    if (!agencyBody) agencyBody = '<tr><td colspan="5">No agency has a pending contract past its start date in this file.</td></tr>';
    var contractBody = contracts.map(function (row) {
      var links = [];
      if (row.checkbookUrl) links.push('<a href="' + text(row.checkbookUrl) + '">Checkbook</a>');
      if (row.epinUrl) links.push('<a href="' + text(row.epinUrl) + '">E-PIN ' + text(row.pin) + "</a>");
      return "<tr><td>" + text(row.agency) + "<br><span>" + kind(row.stratum) + "</span></td><td>" + text(row.vendor) + "</td><td class=\\"num\\">" + money(row.amountUsd) + "</td><td>" + dayLabel(row.startDate) + "</td><td class=\\"num\\">" + days(row.daysPastStart) + "</td><td>" + (links.join(" · ") || "—") + "</td></tr>";
    }).join("");
    if (!contractBody) contractBody = '<tr><td colspan="6">No pending contract past its start date is listed.</td></tr>';
    var stageBody = stages.map(function (stage) {
      return "<tr><th scope=\\"row\\">" + text(stage.label) + "</th><td class=\\"num\\">" + days(stage.medianDays) + "</td><td class=\\"num\\">" + days(stage.p75Days) + "</td><td class=\\"num\\">" + days(stage.p90Days) + "</td><td class=\\"num\\">" + days(stage.benchmarkDays) + "</td><td class=\\"num\\">" + days(stage.matched) + "</td></tr>";
    }).join("");
    if (!stageBody) stageBody = '<tr><td colspan="6">No stage has both boundary dates in this file.</td></tr>';
    live.innerHTML = ""
      + '<h3 id="pending-registration-past-start">Pending registration past start date</h3>'
      + '<div class="oversight-figures" aria-label="Citywide pending contracts past the start date"><div><dt>Standard contracts</dt><dd>' + (city.standard || 0) + '</dd></div><div><dt>Discretionary</dt><dd>' + (city.discretionary || 0) + '</dd></div><div><dt>Pool controls</dt><dd>' + (city.pool || 0) + '</dd></div></div>'
      + '<div class="oversight-scroll"><table class="oversight-table"><caption>Pending contracts past the start date, by agency. Standard contracts are counted apart from discretionary awards and master-agreement pool controls.</caption><thead><tr><th scope="col">Agency</th><th scope="col">Standard</th><th scope="col">Discretionary</th><th scope="col">Pool controls</th><th scope="col">Pending past start</th></tr></thead><tbody>' + agencyBody + "</tbody></table></div>"
      + '<div class="oversight-scroll"><table class="oversight-table"><caption>Largest pending contracts whose start date has passed. Days are calendar days after the printed start date.</caption><thead><tr><th scope="col">Agency</th><th scope="col">Contractor</th><th scope="col">Amount</th><th scope="col">Start</th><th scope="col">Days past start</th><th scope="col">Checkbook and E-PIN</th></tr></thead><tbody>' + contractBody + "</tbody></table></div>"
      + '<h3 id="contract-stage-dwell">Contract stage clock</h3>'
      + '<div class="oversight-scroll"><table class="oversight-table"><caption>Observed calendar days at each measured stage, beside the City Comptroller benchmark. The count is contracts with both boundary dates.</caption><thead><tr><th scope="col">Stage</th><th scope="col">Median days</th><th scope="col">75th percentile</th><th scope="col">90th percentile</th><th scope="col">Comptroller benchmark days</th><th scope="col">Matched contracts</th></tr></thead><tbody>' + stageBody + "</tbody></table></div>"
      + "<p>" + text(payload.note || "A percentile beside a benchmark is a comparison. It is not a finding that a contract met or missed a legal deadline.") + "</p>";
  }

  root.paintContractClock = paint;
  fetch(endpoint, { headers: { Accept: "application/json" } }).then(function (response) {
    if (!response.ok) throw new Error("unavailable");
    return response.json();
  }).then(paint).catch(function () { paint({ ok: false }); });
})();
`;

export function renderRetroactiveLivePanelsHtml() {
  return `<section class="lead-section lead-card lead-live-panel" id="proposed-contracts-already-started" data-endpoint="${PROPOSED_RETROACTIVE_ENDPOINT}" aria-labelledby="proposed-contracts-already-started-title">
<h2 id="proposed-contracts-already-started-title">Proposed contracts already started</h2>
<p class="lead-cases-note">Contracts proposed in the City Record whose start date has already passed, while written comments are still open. Standard procurements are listed apart from Council and borough discretionary line-item appropriations.</p>
<p class="lead-cases-note" data-proposed-retroactive-status="1">The current list is not available right now.</p>
<div data-proposed-retroactive-live="1" hidden></div>
</section>
<section class="lead-section lead-card lead-live-panel" id="contract-stage-clock" data-endpoint="${CONTRACT_CLOCK_ENDPOINT}" aria-labelledby="contract-stage-clock-title">
<h2 id="contract-stage-clock-title">Pending registration and the stage clock</h2>
<p class="lead-cases-note">Checkbook pending contracts whose printed start date is already past, counted apart for standard contracts, discretionary awards, and master-agreement pool controls, plus the observed time at each measured stage beside the Comptroller's published benchmark.</p>
<p class="lead-cases-note" data-contract-clock-status="1">The contract clock is not available right now.</p>
<div data-contract-clock-live="1" hidden></div>
</section>`;
}

export function renderRetroactiveLivePanelsScript() {
  return `<script>${PROPOSED_RETROACTIVE_CLIENT}\n${CONTRACT_CLOCK_CLIENT}</script>`;
}
