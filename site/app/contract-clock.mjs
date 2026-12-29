// Concise dated milestone rail for a contract that has linked lifecycle dates.
// Stages without a date are omitted. The note says omission is not a denial.

const CONTRACT_MILESTONE_NOTE = "Stages without a date on this record are left off. That does not mean they did not happen.";

const API = () => String(globalThis.CROL_API_ORIGIN || "https://api.cityscroll.org").replace(/\/$/, "");

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));
}

function dayLabel(iso) {
  const parts = String(iso || "").split("-");
  if (parts.length !== 3) return "";
  const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const month = months[Number(parts[1]) - 1];
  if (!month) return "";
  return `${month} ${Number(parts[2])}, ${parts[0]}`;
}

export function contractMilestoneRailHtml(milestones, { note = CONTRACT_MILESTONE_NOTE } = {}) {
  const dated = (Array.isArray(milestones) ? milestones : []).filter((item) => item && item.label && item.date && dayLabel(item.date));
  if (!dated.length) return "";
  const items = dated.map((item) => {
    const when = dayLabel(item.date);
    return `<li><time datetime="${escapeHtml(item.date)}">${escapeHtml(when)}</time> ${escapeHtml(item.label)}</li>`;
  }).join("");
  return `<section class="contract-clock-rail" aria-labelledby="contract-clock-rail-title">` +
    `<h3 id="contract-clock-rail-title" class="chain-h">Dates on record</h3>` +
    `<ol>${items}</ol>` +
    `<p>${escapeHtml(note)}</p>` +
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
  const html = contractMilestoneRailHtml(payload?.milestones, { note: payload?.note || CONTRACT_MILESTONE_NOTE });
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
