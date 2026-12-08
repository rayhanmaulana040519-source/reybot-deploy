#!/bin/sh
# REYBOT — the inner half of the bridge: wait for the terminal, then serve.
set -e
i=0
while [ "$i" -lt 180 ]; do
  if [ -f "/config/.wine/drive_c/Program Files/MetaTrader 5/terminal64.exe" ]; then
    break
  fi
  i=$((i + 1))
  sleep 5
done
# mt5linux spawns `wine <python> server.py` itself, so the positional argument
# is the interpreter's Linux path inside the prefix, not a Windows path
exec wine /opt/py311/python.exe -m mt5linux --host 0.0.0.0 -p 8002 /opt/py311/python.exe
