#!/bin/sh
# server/start.sh — start browser-mcp in the background, unless it already answers, and wait until it does:
# for a container's entrypoint or an eval's harness to run before the agent. Dependencies are installed beside
# it on first use. BROWSER_MCP_LOG: where it logs.
dir="$(cd "$(dirname "$0")" && pwd)"
port="${BROWSER_MCP_PORT:-9333}"
health="http://127.0.0.1:$port/health"
curl -sf "$health" >/dev/null 2>&1 && exit 0
[ -d "$dir/node_modules" ] || (cd "$dir" && npm ci --omit=dev --silent --no-audit --no-fund) || exit 1
log="${BROWSER_MCP_LOG:-/tmp/browser-mcp.log}"
mkdir -p "$(dirname "$log")"
nohup node "$dir/server.mjs" > "$log" 2>&1 &
for _ in $(seq 1 60); do curl -sf "$health" >/dev/null 2>&1 && exit 0; sleep 0.25; done
echo "browser-mcp did not start: $log" >&2
cat "$log" >&2
exit 1
