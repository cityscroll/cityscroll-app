import { renderAgencyContractingFindings } from "../agency_contracting_findings.mjs";

export const contractingFindingsSection = Object.freeze({
  id: "contracting-findings",
  // After the fiscal sections (fiscal context, contracts, vendors, lobbying).
  // Written into the document. A finding lists at most five printed names,
  // which is small enough for the page itself. The deferred relationship
  // fragment is already the heavy file, and this reading is not fetched from it.
  static: true,
  order: 43,
  render(view) {
    return renderAgencyContractingFindings(
      view.displayView?.contracting_findings || view.view?.contracting_findings || null,
    );
  },
});
