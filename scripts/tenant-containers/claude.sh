#!/bin/sh
set -e
prompt=$(cat)
case "$prompt" in
  *"AGENT USES ALL MEMORY"*) exec tail /dev/zero ;;
  *"COMMAND USES ALL MEMORY"*) tail /dev/zero || true ;;
esac
echo "made by $(id -un) with $(cat /tool.txt)" > made.txt
git add made.txt
git -c user.name=t -c user.email=t@example.com commit --quiet --message "work"
echo '{"type":"system","subtype":"init","session_id":"s","mcp_servers":[{"name":"phoebe","status":"connected"}]}'
echo '{"type":"result","result":"done","total_cost_usd":1,"modelUsage":{"m":{"inputTokens":1,"outputTokens":1}}}'
