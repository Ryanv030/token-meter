# Token Meter: hand the dashboard app Claude Code's latest usage-limit numbers.
#
# Claude Code passes its status line command a JSON description of the session
# on standard input, including `rate_limits`. Paste this block into your status
# line script, right after the line that reads that input into `$input`
# (for example `input=$(cat)`). It needs `jq`. It does nothing unless the app
# has created its data folder, and it writes only the limit numbers.
TM_DIR="$HOME/Library/Application Support/Token Meter"
if [ -d "$TM_DIR" ]; then
  if jq -ce 'select(.rate_limits != null) | {rate_limits, saved_at: now}' \
      <<<"$input" >"$TM_DIR/claude-limits.json.$$" 2>/dev/null; then
    mv -f "$TM_DIR/claude-limits.json.$$" "$TM_DIR/claude-limits.json"
  else
    rm -f "$TM_DIR/claude-limits.json.$$"
  fi
fi
