#!/usr/bin/env bash
# Reads the RCA report on stdin and prints one field.
#   parse-rca.sh verdict  -> code_fix | no_code_fix | inconclusive (anything unclear is inconclusive)
#   parse-rca.sh summary  -> the SUMMARY: line, at most 300 characters (empty if missing)
set -euo pipefail
field="${1:-verdict}"
report="$(cat)"
case "$field" in
  verdict)
    v="$(printf '%s\n' "$report" | tr -d '\r' | grep -iE '^[*_` ]*VERDICT[*_` ]*:' | tail -1 \
      | sed -E 's/^[^:]*:[*_` ]*//; s/[*_` .]*$//' | tr '[:upper:]' '[:lower:]' || true)"
    case "$v" in code_fix|no_code_fix|inconclusive) echo "$v" ;; *) echo inconclusive ;; esac
    ;;
  summary)
    printf '%s\n' "$report" | tr -d '\r' | grep -iE '^[*_` ]*SUMMARY[*_` ]*:' | tail -1 \
      | sed -E 's/^[^:]*:[*_` ]*//; s/[[:space:]]+$//' | cut -c1-300 || true
    ;;
  *) echo "usage: parse-rca.sh verdict|summary" >&2; exit 2 ;;
esac
