#!/bin/sh
# Runs both desktop testbed suites whole, each into its own report: the AppKit
# sign-in form into .e2e, TaskBoard into .e2e/swiftui. Both run even when the
# first fails. A filter or a flag selects within one suite, so this script
# takes none: pass them to `pnpm test` (AppKit) or `pnpm test:swiftui`
# (TaskBoard).
set -u
if [ "$#" -gt 0 ]; then
  echo "test:all takes no arguments: pass them to 'pnpm test' (AppKit) or 'pnpm test:swiftui' (TaskBoard)" >&2
  exit 2
fi
pnpm run test
appkit=$?
pnpm run test:swiftui
swiftui=$?
[ "$appkit" -eq 0 ] && [ "$swiftui" -eq 0 ]
