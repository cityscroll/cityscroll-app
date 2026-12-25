// Required-discovery entry point for the cost-control contract suites. The
// individual modules remain directly runnable for focused card verification.
import "../tools/test_worker_route_publication_noop.mjs";
import "../tools/test_worker_route_slice_reuse.mjs";
import "../tools/test_worker_cost_attribution.mjs";
import "../tools/test_worker_warehouse_cost_experiment.mjs";
import "../tools/test_worker_all_meter_release_gate.mjs";
import "../tools/test_worker_cost_actions_log_guard.mjs";
import "../tools/test_worker_cost_acquisition.mjs";
import "../tools/test_worker_tail_attachment.mjs";
import "../tools/test_worker_observability_settings.mjs";
import "../tools/test_worker_cost_capture_guard.mjs";
import "../tools/test_worker_cost_wrangler_tail_framing.mjs";
import "../tools/test_route_scoped_lookup_serving.mjs";
