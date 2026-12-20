#!/usr/bin/env bash
# Builds agent settings from the RCA MCP config (Claude's {"mcpServers": {...}} format, see the workflow).
#   agent-config.sh opencode <opencode-rca.json> <mcp.json>  -> OpenCode config: servers converted, and the rca
#                                                              agent allowed each server's tools (<name>_*)
#   agent-config.sh claude-tools <mcp.json>                  -> one "mcp__<name>" per extra server, for --allowedTools
# Server names must match ^[A-Za-z0-9-]{1,64}$ so they can't widen a permission pattern.
set -euo pipefail
mode="${1:-}"
names_ok='(.mcpServers // {}) | keys | all(test("^[A-Za-z0-9-]{1,64}$"))'
case "$mode" in
  opencode)
    base="$2"; mcp="$3"
    jq -e "$names_ok" "$mcp" >/dev/null || { echo "agent-config: bad MCP server name in $mcp" >&2; exit 1; }
    jq -n --slurpfile base "$base" --slurpfile m "$mcp" '
      ($m[0].mcpServers // {}) as $servers
      | ($servers | with_entries(.value |= (
          if (.type // "stdio") == "stdio"
          then {type: "local", command: ([.command] + (.args // [])), environment: (.env // {}), enabled: true}
          else {type: "remote", url: .url, headers: (.headers // {}), enabled: true} end))) as $converted
      | ($base[0].agent.rca.permission) as $p
      | ($p | del(.external_directory)) as $head
      | ($servers | keys | map({key: (. + "_*"), value: "allow"}) | from_entries) as $allow
      | $base[0]
      | .mcp = $converted
      | .agent.rca.permission = ($head + $allow + {external_directory: $p.external_directory})'
    ;;
  claude-tools)
    mcp="$2"
    jq -e "$names_ok" "$mcp" >/dev/null || { echo "agent-config: bad MCP server name in $mcp" >&2; exit 1; }
    jq -r '(.mcpServers // {}) | keys[] | select(. != "antibody-rca") | "mcp__" + .' "$mcp"
    ;;
  *) echo "usage: agent-config.sh opencode <base.json> <mcp.json> | claude-tools <mcp.json>" >&2; exit 2 ;;
esac
