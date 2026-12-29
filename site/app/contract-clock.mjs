// Concise dated milestone rail for a contract that has linked lifecycle dates.
// Stages without a date are omitted. The note says omission is not a denial.

const API = () => String(globalThis.CROL_API_ORIGIN || "https://api.cityscroll.org").replace(/\/$/, "");

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));
}

function dayStamp(iso) {
  return /^(\d{4})-(\d{2})-(\d{2})$/.test(String(iso || "")) ? String(iso) : "";
}

export function contractMilestoneRailHtml(milestones, { note = "", title = "" } = {}) {
  const dated = (Array.isArray(milestones) ? milestones : []).filter((item) => item && item.label && dayStamp(item.date));
  if (!dated.length || !title) return "";
  const items = dated.map((item) => {
    const when = dayStamp(item.date);
    return `<li><time datetime="${escapeHtml(when)}">${escapeHtml(when)}</time> ${escapeHtml(item.label)}</li>`;
  }).join("");
  const caveat = note ? `<p>${escapeHtml(note)}</p>` : "";
  return `<section class="contract-clock-rail" aria-labelledby="contract-clock-rail-title">` +
    `<h3 id="contract-clock-rail-title" class="chain-h">${escapeHtml(title)}</h3>` +
    `<ol>${items}</ol>` +
    caveat +
    `</section>`;
}

export async function mountContractClockRail(host, record) {
  if (!host || !record) return;
  const pin = record.pin || record.epin || record.fields?.pin || "";
  const contractId = record.contract_id || record.contractId || record.fields?.contract_id || "";
  if (!pin && !contractId) return;
  const params = new URLSearchParams();
  if (pin) params.set("pin", String(pin));
  if (contractId) params.set("contract_id", String(contractId));
  let payload = null;
  try {
    const response = await fetch(`${API()}/procurement/oversight/contract-clock?${params}`, { headers: { Accept: "application/json" } });
    if (!response.ok) return;
    payload = await response.json();
  } catch {
    return;
  }
  if (!host.isConnected) return;
  const html = contractMilestoneRailHtml(payload?.milestones, { note: payload?.note || "", title: payload?.title || "" });
  host.querySelector("[data-contract-clock-rail]")?.remove();
  if (!html) return;
  const mount = document.createElement("div");
  mount.dataset.contractClockRail = "1";
  mount.innerHTML = html;
  const lifecycle = host.querySelector("#dlifecycle");
  if (lifecycle) lifecycle.insertAdjacentElement("afterend", mount);
  else host.appendChild(mount);
}

if (typeof globalThis !== "undefined") globalThis.mountContractClockRail = mountContractClockRail;
