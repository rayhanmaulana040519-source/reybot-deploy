#!/bin/sh
# REYBOT — start the upstream init, then the 64-bit bridge beside it.
#
# s6 (the upstream init) brings up Wine, the terminal and the VNC desktop. The
# bridge that can actually attach to the 64-bit terminal is started here after
# a short wait, on port 8002.
set -e
/opt/mt5_bridge.sh >/tmp/mt5_bridge.log 2>&1 &
exec /init
