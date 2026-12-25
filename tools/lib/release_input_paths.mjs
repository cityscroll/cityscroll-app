// Pin and receipt paths shared by the release readers and warehouse refresh.
export const CONTRACTS_AWARDS_PIN = "ops/first-class-refresh/contracts-awards-release-pin.json";
export const CONTRACTS_AWARDS_RECEIPT = ".artifacts/contracts-awards-release-input-receipt.json";
export const LOOKUP_TAIL_PIN = "ops/first-class-refresh/lookup-tail-release-pin.json";
export const LOOKUP_TAIL_RECEIPT = ".artifacts/lookup-tail-release-input-receipt.json";

// The notice-subject buckets are derived from the sealed procurement model.
// The catalog publication that serves them writes no pin row, so the tool that
// owns the spine and awards rows carries this row with the same cohort.
export const PROCUREMENT_INPUT_PIN_TOOL = "tools/refresh_procurement_input_pins.mjs";
export const NOTICE_SUBJECT_BUCKETS_DATASET = Object.freeze({
  dataset_id: "notice-procurement-subject-buckets",
  pin: LOOKUP_TAIL_PIN,
});
