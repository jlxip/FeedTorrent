SHELL = /bin/sh
NPM_READY = dev/node_modules/.feedtorrent-ready
NATIVE_SRC = lib/backends/libtorrent/src/native
NATIVE_READY = .tools/native/.ready
WEB_READY = app/ui/dist/.ready
WEB_SOURCES = app/ui/. app/ui/vendor app/ui/*.ts app/ui/theme.js app/ui/app.css app/ui/index.html app/ui/tsconfig.json app/ui/vendor/*
CHECK_ROOT = test -f Makefile && test -f Cargo.toml && grep -q '^name = "feedtorrent"$$' app/native/Cargo.toml && test -f app/ui/tsconfig.json || { echo 'Run make from the FeedTorrent repository root.' >&2; exit 1; }
WASM_CHECK = cargo check --locked --offline -p feedtorrent-bep -p feedtorrent-posts -p feedtorrent-core -p feedtorrent-browser --target wasm32-unknown-unknown && node dev/tests/bep-consumer.mjs && node dev/tests/posts-consumer.mjs && node dev/tests/core-conformance.mjs
BROWSER_TEST = FEEDTORRENT_BROWSER_EXTENDED=1 FEEDTORRENT_BROWSER_NATIVE=1 node dev/tests/browser.mjs && FEEDTORRENT_BROWSER_CROSS=1 node dev/tests/browser.mjs
UI_TEST = node dev/scripts/ui.mjs
UI_ARGS =
UNIT_ARGS = --workspace
ALL_NATIVE_SUITES = bep44 bep50 network peers tls private edge-cases open-cwd posts publishing key-vault retention organization storage creation images http-ports webtorrent startup first-run replica-identity source-preview dht-gateway dht-gateway-write dht-gateway-notify program-version application-updates

NATIVE_SUITES = $(ALL_NATIVE_SUITES)
NATIVE_TEST_JOBS ?= 1
NATIVE_TEST = node dev/scripts/native.mjs --all "$(ALL_NATIVE_SUITES)" --jobs "$(NATIVE_TEST_JOBS)"

all: build

.PHONY: browser test-browser runweb webrun web-assets client-web
client-web: $(NPM_READY) root
	node dev/scripts/client.mjs
web: web-assets
	node dev/scripts/browser.mjs --assets-prepared
	$(MAKE) client-web
browser: web
runweb: web
	node dev/scripts/runweb.mjs $(ARGS)
webrun: runweb

test-browser: web build test-deps
	$(BROWSER_TEST)

DHT_BRIDGE_TEST_ARGS ?= --project chrome
.PHONY: test-dht-bridge
test-dht-bridge: web-assets native-deps test-deps
	node dev/scripts/browser.mjs --assets-prepared
	cargo build --locked --release -p feedtorrent-libtorrent --example bep44-peer
	node --test dev/tests/dht-verification.test.mjs
	node dev/node_modules/playwright/cli.js test --config dev/dht-bridge.playwright.config.ts $(DHT_BRIDGE_TEST_ARGS)

.PHONY: all root build deps native-deps web native licenses run test test-native-prebuilt test-integration-prebuilt test-native test-unit test-integration test-integration-body test-build test-platform test-ui test-ports check check-native check-rust check-web check-wasm test-safari test-deps verify-source clean host-wasm host-ui host-browser
# GNU Make and BSD make expose requested goals under different names. Keep
# preparation in a child graph so the preflight finishes before parallel work.
test-ports:
	@$(CHECK_ROOT)
	@node dev/scripts/test-ports.mjs --goals "$(MAKECMDGOALS) $(.TARGETS)" --native-suites "$(NATIVE_SUITES)"
root:
	@$(CHECK_ROOT)

deps: $(NPM_READY) native-deps
$(NPM_READY): dev/package.json dev/package-lock.json
	@$(CHECK_ROOT)
	cd dev && npm ci --ignore-scripts
	touch "$@"

verify-source: root
	sh dev/scripts/native-deps.sh --verify-source
native-deps: root $(NATIVE_READY)
	NATIVE_JOBS="$(NATIVE_JOBS)" sh dev/scripts/native-deps.sh --ensure
$(NATIVE_READY): dev/cmake/webtorrent-admission.cmake $(NATIVE_SRC)/websocket_tracker_connection.cpp $(NATIVE_SRC)/include/libtorrent/aux_/websocket_tracker_connection.hpp $(NATIVE_SRC)/include/libtorrent/aux_/rtc_offer_admission.hpp dev/scripts/native-deps.sh dev/cmake/native.cmake $(NATIVE_SRC)/ice_ports.h $(NATIVE_SRC)/ice_budget.h $(NATIVE_SRC)/metadata_gate.h dev/cmake/openbsd.cmake dev/cmake/openbsd-multicast.h dev/cmake/openbsd-webrtc.cmake dev/cmake/openbsd-ice.h .gitmodules
	@$(CHECK_ROOT)
	NATIVE_JOBS="$(NATIVE_JOBS)" sh dev/scripts/native-deps.sh

web-assets: $(WEB_READY)
$(WEB_READY): $(WEB_SOURCES) $(NPM_READY) dev/scripts/web.sh
	@$(CHECK_ROOT)
	sh dev/scripts/web.sh

native: web-assets native-deps
	cargo build --locked --release
licenses: native
	node dev/scripts/licenses.mjs
build: licenses
run: build
	./target/release/feedtorrent $(ARGS)

test-deps: $(NPM_READY)
	@$(CHECK_ROOT)
	NATIVE_JOBS="$(NATIVE_JOBS)" sh dev/scripts/test-deps.sh

test: validation-preflight
	@case " $(MAKECMDGOALS) $(.TARGETS) " in *" check "*) wasm=;; *) wasm=host-wasm;; esac; \
	  $(MAKE) test-unit test-integration-body test-build test-platform $$wasm host-ui host-browser
test-native: validation-preflight
	$(MAKE) test-unit test-integration-body test-build test-platform
# CI consumers receive the audited executable before compiling unit tests/examples.
test-native-prebuilt: validation-preflight
	node dev/ci/prebuilt.mjs verify
	$(MAKE) test-unit
	$(MAKE) test-integration-prebuilt
	$(MAKE) test-build
	@if [ "$$(uname -s)" = OpenBSD ]; then node dev/tests/desktop.mjs; fi
	node dev/ci/prebuilt.mjs verify
test-integration-prebuilt: web-assets native-deps test-deps
	$(NATIVE_TEST) --validate -- $(NATIVE_SUITES)
	cargo build --locked --release -p feedtorrent-libtorrent -p feedtorrent-pubsub-udp --examples
	$(NATIVE_TEST) -- $(NATIVE_SUITES)
test-unit: web-assets native-deps
	node dev/tests/rtc-admission.mjs
	node dev/scripts/unit.mjs $(UNIT_ARGS)
test-build: $(NPM_READY) root
	node dev/tests/make-entry.mjs
	python3 dev/tests/validation-env.py
	python3 dev/tests/promote.py
	node --test dev/tests/client-artifact.test.mjs dev/tests/client-replicas.test.mjs dev/tests/client-seeds.test.mjs dev/tests/client.test.mjs dev/tests/application-updates-fixture.test.mjs dev/tests/package.test.mjs dev/tests/runweb.test.mjs dev/tests/release.test.mjs dev/tests/pre-commit.test.mjs dev/tests/validation.test.mjs dev/tests/test-deps.test.mjs dev/tests/disk-image.test.mjs dev/tests/test-ports.test.mjs dev/tests/program-version.test.mjs dev/tests/webtorrent-fixture.test.mjs dev/tests/openbsd-result.test.mjs dev/tests/native-runner.test.mjs dev/tests/prebuilt.test.mjs dev/tests/rust-cache.test.mjs dev/tests/post-fixtures.test.mjs
test-integration: validation-preflight
	@if $(VALIDATION_CHECKOUT); then \
	  FEEDTORRENT_VALIDATION_MAKE="$(VALIDATION_MAKE)" FEEDTORRENT_VALIDATION_NATIVE_JOBS="$(NATIVE_TEST_JOBS)" node dev/scripts/validate.mjs --capture-native -- $(NATIVE_SUITES); \
	else $(MAKE) test-integration-body; fi
test-integration-body: build test-deps
	$(NATIVE_TEST) --validate -- $(NATIVE_SUITES)
	cargo build --locked --release -p feedtorrent-libtorrent -p feedtorrent-pubsub-udp --examples
	$(NATIVE_TEST) -- $(NATIVE_SUITES)
test-platform: build test-deps
	@if [ "$$(uname -s)" = OpenBSD ]; then node dev/tests/desktop.mjs; fi
test-ui:
	@if $(VALIDATION_CHECKOUT) && [ "$$(uname -s)" != OpenBSD ]; then \
	  FEEDTORRENT_VALIDATION_MAKE="$(VALIDATION_MAKE)" node dev/scripts/validate.mjs --capture-ui -- $(UI_ARGS); \
	else $(MAKE) test-ui-raw; fi
test-ui-raw: build test-deps web
	$(UI_TEST) $(UI_ARGS)

.PHONY: fmt check-fmt check-rust-fmt check-web-fmt check-clippy validation-preflight
fmt: $(NPM_READY) root
	cargo fmt --all
	node dev/scripts/format-web.mjs --write

check-fmt: check-rust-fmt
	$(MAKE) check-web-fmt
check-rust-fmt: root
	@cargo fmt --all -- --check || { echo 'Run make fmt to apply formatting.' >&2; exit 1; }
check-web-fmt: $(NPM_READY) root
	node dev/scripts/format-web.mjs --check

# Share preparation when checks and native tests are requested in one parallel invocation.
validation-preflight: test-ports
	@case " $(MAKECMDGOALS) $(.TARGETS) " in *" check "*|*" check-native "*) $(MAKE) check-fmt;; esac

check: validation-preflight
	$(MAKE) check-clippy check-web host-wasm
check-native: validation-preflight
	$(MAKE) check-clippy check-web
check-rust: check-rust-fmt
	$(MAKE) check-clippy
check-clippy: web-assets native-deps
	sh dev/scripts/clippy.sh
check-web: $(NPM_READY) root
	node dev/node_modules/typescript/bin/tsc -p app/ui/tsconfig.json --noEmit

check-wasm: root
	$(WASM_CHECK)
# Default suites follow the host's capabilities; explicit targets remain available.
host-wasm: root
	@if [ "$$(uname -s)" != OpenBSD ]; then $(WASM_CHECK); fi
host-web: build test-deps
	@if [ "$$(uname -s)" != OpenBSD ]; then $(MAKE) web; fi
host-ui: host-web
	@if [ "$$(uname -s)" != OpenBSD ]; then $(UI_TEST) $(UI_ARGS); fi

test-safari: build test-deps
	node dev/tests/safari.mjs
clean: root
	rm -rf -- target app/ui/dist

.PHONY: host-web host-browser validate validate-status validation-examples test-ui-raw
host-browser: host-web
	@if [ "$$(uname -s)" != OpenBSD ]; then $(BROWSER_TEST); fi

validation-examples: native-deps
	cargo build --locked --release -p feedtorrent-libtorrent -p feedtorrent-pubsub-udp --examples

VALIDATION_MAKE = $(MAKE)
VALIDATION_CHECKOUT = [ -z "$$CI$$FEEDTORRENT_TEST_BINARY$$FEEDTORRENT_TEST_RUN_DIR$$FEEDTORRENT_VALIDATION_JOURNAL" ] && [ -f dev/scripts/validate.mjs ] && [ "$$(git rev-parse --show-toplevel 2>/dev/null)" = "$$(pwd -P)" ]

validate:
	FEEDTORRENT_VALIDATION_MAKE="$(VALIDATION_MAKE)" node dev/scripts/validate.mjs $(VALIDATE_ARGS)

validate-status:
	FEEDTORRENT_VALIDATION_MAKE="$(VALIDATION_MAKE)" node dev/scripts/validate.mjs --status $(VALIDATE_ARGS)
