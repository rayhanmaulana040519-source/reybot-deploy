#!/bin/sh
# REYBOT — serve the MT5 client over RPyC with the 64-bit Wine Python.
#
# The upstream bridge uses its 32-bit interpreter, which cannot attach to the
# 64-bit terminal. This one runs beside it on 8002 and is what the bot uses.
set -e
export WINEPREFIX=/config/.wine
export DISPLAY=:1
i=0
while [ "$i" -lt 180 ]; do
  if [ -f "/config/.wine/drive_c/Program Files/MetaTrader 5/terminal64.exe" ]; then
    break
  fi
  i=$((i + 1))
  sleep 5
done
exec wine /opt/py311/python.exe -m mt5linux --host 0.0.0.0 -p 8002 -w /opt/py311/python.exe
