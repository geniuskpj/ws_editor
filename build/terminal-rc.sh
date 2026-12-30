# ws-editor terminal shell integration (generated; committed source: build/terminal-rc.sh)
# spawn-time size: stty once from the env (script.exe defaults 80x25)
stty cols "$WSEDIT_TERM_COLS" rows "$WSEDIT_TERM_ROWS" 2>/dev/null || true
kill -s WINCH $$ 2>/dev/null || true
# live-resize watcher: polls the per-session ctl file (100ms); applies stty +
# WINCH silently when the server records a new grid. SIGTTOU ignored so a
# background job may set the tty; ALL output -> /dev/null (invisible resize).
if [ -n "$WSEDIT_CTL" ]; then
  (
    trap '' TTOU
    last=''
    while :; do
      if [ -f "$WSEDIT_CTL" ]; then
        cur="$(cat "$WSEDIT_CTL" 2>/dev/null || true)"
        if [ -n "$cur" ] && [ "$cur" != "$last" ]; then
          last="$cur"
          set -- $cur
          if [ -n "${1:-}" ] && [ -n "${2:-}" ]; then
            stty cols "$1" rows "$2" 2>/dev/null && kill -s WINCH $$ 2>/dev/null || true
          fi
        fi
      fi
      sleep 0.1
    done
  ) >/dev/null 2>&1 &
fi
