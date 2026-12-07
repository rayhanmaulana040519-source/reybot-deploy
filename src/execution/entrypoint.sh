#!/bin/sh
# REYBOT — start a virtual X display, then run the adapter with the Windows
# interpreter inside the Wine prefix. Wine needs a display even in headless mode.
set -e
Xvfb :99 -screen 0 1280x800x24 >/tmp/xvfb.log 2>&1 &
sleep 2
export DISPLAY=:99
exec wine C:/Python311/python.exe Z:/app/src/execution/mt5_adapter.py
