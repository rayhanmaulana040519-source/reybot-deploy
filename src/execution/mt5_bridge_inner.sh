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
# The server runs on the container's Linux python and spawns the Wine
# interpreter itself (`wine <python> server.py`). Running it under the Windows
# python instead made it look for a `wine` binary inside Wine.
exec python3 -m mt5linux --host 0.0.0.0 -p 8002 /opt/py311/python.exe
