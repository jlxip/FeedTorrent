#!/bin/sh
# Defer the guest's exit status until vmactions has copied diagnostics back.
set -eu
result=.runtime/tests/openbsd-validation.exit
case "${1:-}" in
  capture)
    shift
    test "$#" -gt 0
    mkdir -p .runtime/tests
    rm -f "$result"
    status=0
    "$@" || status=$?
    printf '%s\n' "$status" > "$result"
    echo "OpenBSD validation exited $status; returning diagnostics before checking the result."
    ;;
  check)
    if [ ! -f "$result" ]; then
      echo 'Missing OpenBSD validation result.' >&2
      exit 1
    fi
    status=$(cat "$result")
    case "$status" in
      0) exit 0 ;;
      ''|*[!0-9]*) echo 'Invalid OpenBSD validation result.' >&2; exit 1 ;;
    esac
    if [ "$status" -gt 0 ] && [ "$status" -le 255 ]; then
      echo "OpenBSD validation failed with exit $status; diagnostics have been copied back." >&2
      exit "$status"
    fi
    echo 'Invalid OpenBSD validation result.' >&2
    exit 1
    ;;
  *) echo 'Usage: openbsd-result.sh capture COMMAND... | check' >&2; exit 1 ;;
esac
