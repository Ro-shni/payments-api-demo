#!/usr/bin/env bash
# Copies stdin to stdout with credentials removed: the value of $ANTHROPIC_API_KEY (if set) and anything shaped like
# an Anthropic key or a GitHub token. Used on every agent-written text before it reaches a summary, artifact or PR.
set -euo pipefail
text="$(cat)"
if [ -n "${ANTHROPIC_API_KEY:-}" ]; then text="${text//"$ANTHROPIC_API_KEY"/[redacted]}"; fi
printf '%s\n' "$text" | sed -E 's/sk-ant-[A-Za-z0-9_-]{8,}/[redacted]/g; s/gh[opsur]_[A-Za-z0-9]{20,}/[redacted]/g; s/github_pat_[A-Za-z0-9_]{20,}/[redacted]/g'
