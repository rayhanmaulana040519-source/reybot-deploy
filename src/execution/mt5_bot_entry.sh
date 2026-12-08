#!/bin/sh
# REYBOT — wait for the terminal's RPyC port, then run the adapter.
#
# The terminal container needs a minute or two on its first start (it installs
# and launches MetaTrader inside Wine), so this waits instead of failing once.
set -e
HOST="${MT5_RPYC_HOST:-mt5}"
PORT="${MT5_RPYC_PORT:-8001}"
i=0
while [ "$i" -lt 90 ]; do
  if python3 -c "
import socket,sys
s=socket.socket()
s.settimeout(3)
try:
    s.connect(('$HOST', int('$PORT')))
    print('ok')
except Exception:
    sys.exit(1)
" >/dev/null 2>&1; then
    echo "[MT5 BOT] RPyC at $HOST:$PORT is up"
    break
  fi
  i=$((i + 1))
  sleep 4
done
exec python3 /app/src/execution/mt5_adapter.py
