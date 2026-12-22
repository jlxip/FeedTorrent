#!/bin/sh
set -eu
export PATH="$HOME/.cargo/bin:$PATH"
export NATIVE_JOBS=${NATIVE_JOBS:-2}
export NATIVE_TEST_JOBS=${NATIVE_TEST_JOBS:-2}
host=$(uname -s)
if [ "$host" = Darwin ]; then
  export MACOSX_DEPLOYMENT_TARGET=15.0
fi
case "$host" in
  Darwin|Linux|OpenBSD) make check-native ;;
  *)
    echo "Unsupported CI host: $host" >&2
    exit 1
    ;;
esac
make build test-deps
case "$host" in
  Darwin)
    node dev/node_modules/playwright/cli.js install --with-deps chrome webkit
    if [ "${GITHUB_ACTIONS:-}" = true ]; then
      export FEEDTORRENT_CI_MACOS_MULTICAST=sudo
    fi
    make test-native
    make test-ui UI_ARGS='--project=webkit'
    make test-ui UI_ARGS='publication-live.spec.ts news.spec.ts --project=chrome'
    ;;
  Linux)
    make test-native host-wasm
    ;;
  OpenBSD)
    make test-native
    ;;
esac
node dev/ci/package.mjs
