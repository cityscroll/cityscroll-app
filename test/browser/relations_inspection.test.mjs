import test from "node:test";
import { runBrowserJourney } from "./run_browser_journey.mjs";

test("documented relations open, compare, return and survive a failed record at both widths", () => {
  runBrowserJourney({
    label: "relation inspection",
    harness: "./relations_inspection.py",
  });
});
