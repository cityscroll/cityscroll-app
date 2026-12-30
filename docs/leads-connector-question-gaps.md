# Leads Connector Question Replay Gaps

This document records the questions in the frozen hub question set (`test/fixtures/leads/hub-question-set.json`) that the public read-only MCP connector (`list_leads`, `get_lead`, `get_case`) cannot answer yet, naming the missing record join or field for each gap.

Run the offline pinned replay from a clean checkout with one command:

```bash
node tools/replay_hub_mcp_questions.mjs
```

The replay starts `node tools/serve_local_mcp.mjs --leads-only --port 0 --data-plane-dir test/fixtures/leads/replay-cases`, walks every question's tool path without calling any model or making any outbound network request, and verifies every count, `out_of` denominator, match-status label count, `does_not_show` line, and label-integrity guarantee against `test/fixtures/leads/hub-question-replay-receipt.json`.

## Current Gaps (2 of 51 Questions)

| Question ID | Question | Missing Fields / Join Needed | Current Tool Status |
|---|---|---|---|
| `q:payments-to-vacated-site` | Did the City keep making payments to a site while an order to vacate was in force? | `vacate_order_id`, `vacate_effective_on`, `vacate_rescinded_on`, `bbl`, `payment_issue_date` joined across DOB/HPD vacate orders and Checkbook NYC site payments | No published lead joins vacate-order active intervals against City payment dates yet. |
| `q:donors-holding-overseen-agency-contracts` | Do campaign donors hold contracts with agencies the recipient official oversees? | `contributor_id`, `recipient_committee`, `committee_jurisdiction_agencies`, `vendor_id`, `agency_code`, `match_label` joined across Campaign Finance Board filings and Checkbook NYC contracts | No published lead joins donor-to-committee jurisdiction against agency vendor awards with match-status labels yet. |

## Case-Row Availability Note

All 33 leads in `site/data/leads.json` answer `list_leads` and `get_lead` with exact counts, `out_of` denominators, match-status labels, and `does_not_show` limits. For leads whose case-level rows are not yet published in the data plane, `get_case` returns `{ available: false, reason }` rather than an empty list or an unlabeled match, and any `shared_name` or `contradicted` row is withheld before leaving the connector.
