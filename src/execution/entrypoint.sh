#!/bin/sh
# REYBOT — start the virtual display, then the MT5 terminal, then the adapter.
#
# The MetaTrader5 package attaches to a terminal already running in this Wine
# prefix: creating one from inside the package failed with "Process create failed".
# The terminal is therefore launched here first, and the adapter initialises
# against it (no path in the call).
set -e
Xvfb :99 -screen 0 1280x800x24 >/tmp/xvfb.log 2>&1 &
sleep 2
export DISPLAY=:99
wine 'C:\Program Files\MetaTrader 5\terminal64.exe' >/tmp/terminal.log 2>&1 &
sleep 20
unset MT5_TERMINAL_PATH
exec wine C:/Python311/python.exe Z:/app/src/execution/mt5_adapter.py
