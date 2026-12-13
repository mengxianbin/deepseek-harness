#!/bin/sh
# Main-branch code-update event → immediate restart-signal judgment.
# signal-event-trigger-1213 (design §三 路④). The P5 cancellation of the hook
# path is reversed by user ruling 2026-12-13: OH-1110 moved the judgment to an
# external collector writing a file, so a hook needs no API credentials, and
# both repos now carry hooks infrastructure (harness lefthook-managed
# dsh-hooks, dsh-web the same directory). Polling 路① keeps running as the
# floor — this path only cuts the latency to seconds and never waits on
# auto-build (the judgment is a pure read of git + stamps).
#
# Branch gate FIRST at the shell layer: worktree/feature commits exit before
# node boots (~100ms instead of the full import graph). The TypeScript gate
# (--trigger=event → isMainlineEventBranch) re-checks authoritatively.
branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null) || exit 0
case "$branch" in
  master|main|dev) ;;
  *) exit 0 ;;
esac
dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec node "$dir/signal-collect.ts" --trigger=event
