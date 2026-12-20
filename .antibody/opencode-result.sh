#!/usr/bin/env bash
# Reads `opencode run --format json` events on stdin and prints the agent's last text part (its final answer).
# Lines that aren't JSON are skipped; prints nothing if the run produced no text.
set -euo pipefail
jq -Rrn '[inputs | fromjson? | select(type == "object" and .type == "text") | .part.text // empty] | last // empty'
