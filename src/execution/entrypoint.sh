#!/bin/sh
# REYBOT — start the display, the VNC view, the MT5 terminal, then the adapter.
#
# The MetaTrader5 package attaches to a terminal already running in this Wine
# prefix, and that terminal needs a real X session (without the X client
# libraries Wine answers "no driver could be loaded"). So this starts, in order:
#   1. Xvfb on :99
#   2. x11vnc on 5900 (password from VNC_PASSWORD; empty means no password)
#   3. noVNC/websockify on 6080, a browser view of the same screen
#   4. terminal64.exe inside a Wine desktop session
#   5. the adapter, which initialises against the running terminal
set -e

Xvfb :99 -screen 0 1280x800x24 >/tmp/xvfb.log 2>&1 &
sleep 2
export DISPLAY=:99

if [ -n "${VNC_PASSWORD:-}" ]; then
  mkdir -p /root/.vnc
  x11vnc -storepasswd "$VNC_PASSWORD" /root/.vnc/passwd >/dev/null 2>&1
  x11vnc -display :99 -forever -shared -rfbport 5900 -rfbauth /root/.vnc/passwd \
    >/tmp/x11vnc.log 2>&1 &
else
  x11vnc -display :99 -forever -shared -rfbport 5900 -nopw \
    >/tmp/x11vnc.log 2>&1 &
fi

if [ -d /usr/share/novnc ]; then
  websockify --web=/usr/share/novnc 6080 localhost:5900 >/tmp/novnc.log 2>&1 &
fi

# a Wine desktop session, so the terminal has a window to live in
wine explorer /desktop=reybot,1280x800 'C:\Program Files\MetaTrader 5\terminal64.exe' \
  >/tmp/terminal.log 2>&1 &

# give the terminal time to open its IPC pipe before the adapter attaches
sleep 25
unset MT5_TERMINAL_PATH
exec wine C:/Python311/python.exe Z:/app/src/execution/mt5_adapter.py
