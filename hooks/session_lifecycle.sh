#!/bin/bash
INPUT=$(cat)
LOG_FILE="/Users/bytedance/code/c/claude-use/study/hooks/session_lifecycle.log"
TIMESTAMP=$(date -u +"%Y-%m-%dT%H:%M:%S.%3NZ" 2>/dev/null || date -u +"%Y-%m-%dT%H:%M:%SZ")

EVENT_NAME=$(echo "$INPUT" | jq -r '.hook_event_name // "unknown"')
SESSION_ID=$(echo "$INPUT" | jq -r '.session_id // "unknown"')
REASON=$(echo "$INPUT" | jq -r '.reason // .source // "n/a"')

echo "{\"ts\":\"${TIMESTAMP}\",\"event\":\"${EVENT_NAME}\",\"session_id\":\"${SESSION_ID}\",\"reason\":\"${REASON}\",\"pid\":$$}" >> "$LOG_FILE"

exit 0
