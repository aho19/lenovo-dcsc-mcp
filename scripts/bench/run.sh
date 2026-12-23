#!/bin/bash
# Gives one prompt to an agent that has only this MCP server, and records every call and DCSC request.
#   npm run build && scripts/bench/run.sh <label> <prompt> <repetition>
#   npx tsx scripts/bench/report.ts [run ...]
# To compare two versions, run it in a checkout of each with the same BENCH_DIR. Three runs per prompt still vary a lot.
# The import prompt needs IMPORT_FILE: a CFXML file saved with dcsc_export.
set -euo pipefail
label=$1 prompt=$2 rep=$3
repo=$(cd "$(dirname "$0")/../.." && pwd)
bench=${BENCH_DIR:-$repo/artifacts/bench}
run=$bench/$label-$prompt-$rep
[ -e "$run/done" ] && { echo "$run already done"; exit 0; }
text=$(<"$repo/scripts/bench/prompts/$prompt.txt")
if [[ $text == *__IMPORT_FILE__* ]]; then text=${text/__IMPORT_FILE__/${IMPORT_FILE:?set IMPORT_FILE to a CFXML file}}; fi
rm -rf "$run"; mkdir -p "$run/cwd" "$run/state/lenovo-dcsc"; cd "$run/cwd"
# Later runs start with the catalogs the first one read, as on a machine in daily use.
catalogs=$bench/catalogs-$label
if [ -d "$catalogs" ]; then cp -r "$catalogs" "$run/state/lenovo-dcsc/metadata"; fi
cat > ../mcp.json <<J
{"mcpServers":{"lenovo-dcsc":{"command":"bash","args":["-c","exec node '$repo/dist/mcp/server.js' 2>>'$run/mcp.log'"],"env":{"XDG_STATE_HOME":"$run/state","DCSC_ARTIFACT_DIR":"$run/artifacts"}}}}
J
status=0
# The lock keeps live runs serial, as DCSC's firewall requires.
flock "$bench/live.lock" timeout 900 claude -p "$text" --model "${MODEL:-sonnet}" --effort medium --restricted \
  --strict-mcp-config --mcp-config ../mcp.json --tools ToolSearch,ReadMcpResourceTool,ListMcpResourcesTool \
  --allowedTools ToolSearch ReadMcpResourceTool ListMcpResourcesTool mcp__lenovo-dcsc --no-session-persistence \
  --max-budget-usd 4 --output-format stream-json --verbose < /dev/null > ../stream.jsonl 2> ../err.txt || status=$?
if [ -d "$run/state/lenovo-dcsc/metadata" ]; then rm -rf "$catalogs"; cp -r "$run/state/lenovo-dcsc/metadata" "$catalogs"; fi
echo "exit $status" | tee ../done
exit $status
