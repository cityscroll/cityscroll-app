# Local developer targets. CI does not invoke this file.
.PHONY: prepush a11y setup-a11y install-hooks hooks-help module-graph-digest

# Mirror of the required CI gates (reading-level always; browser gates when
# site/** is in the push range or PREPUSH_FULL=1). Same suite as the hook.
prepush:
	@args="--with-reading-level"; \
	if [ "$${PREPUSH_FULL:-0}" = "1" ]; then args="$$args --full"; fi; \
	if [ -n "$${PREPUSH_EXTRA_ARGS:-}" ]; then args="$$args $$PREPUSH_EXTRA_ARGS"; fi; \
	./tools/preflight-required-checks.sh $$args

# Install browser-test Python dependencies once per host, outside any checkout.
setup-a11y:
	./tools/setup_local_a11y_python.sh

# Run the complete browser preflight with the host-persistent Python environment.
a11y:
	./tools/with_local_a11y_python.sh ./tools/preflight-required-checks.sh --full

# Point this clone's hooks at the versioned tools/git-hooks directory.
install-hooks:
	git config core.hooksPath tools/git-hooks
	@echo "hooksPath set to tools/git-hooks (pre-push will run make-equivalent preflight)."
	@echo "Bypass when needed: git push --no-verify"

hooks-help:
	@echo "Install once:  make install-hooks"
	@echo "Run gates:     make prepush (includes reading-level)"
	@echo "Full browser:  make a11y (after one-time 'make setup-a11y')"
	@echo "Bypass push:   git push --no-verify"
	@echo "Site modules:  adding a file under site/ requires regenerating the card profile with node tools/derive_card_profile.mjs; make prepush and the push hook run that check when site/ changed."

# Validate the live module graph and print its check-time fingerprint.
module-graph-digest:
	node tools/site_module_architecture.mjs --check

.PHONY: seed-pins
seed-pins:
	node tools/seed_pins.mjs

# Materializes generated files. Use only in a disposable development checkout.
.PHONY: prepare-offline
prepare-offline: export CITYSCROLL_PIN_MODE := offline
prepare-offline: export NODE_OPTIONS := $(NODE_OPTIONS) --require=$(CURDIR)/tools/test_network.cjs
prepare-offline:
	node tools/hydrate_r2_inputs.mjs --disposable-tree
	node tools/build_shared_procurement_read_model.mjs
	node tools/build_community_board_activity_lookup.mjs
