#!/bin/sh
# REYBOT — serve the MT5 client over RPyC with the 64-bit Wine Python.
#
# The upstream bridge uses a 32-bit interpreter, which cannot attach to the
# 64-bit terminal. This one runs beside it on 8002 and is what our bot uses.
# The /config volume belongs to the container's user, so the Wine call runs as
# that user rather than root.
set -e
if [ "$(id -u)" = "0" ] && id abc >/dev/null 2>&1; then
  exec su abc -s /bin/sh -c 'HOME=/config WINEPREFIX=/config/.wine DISPLAY=:1 /opt/mt5_bridge_inner.sh'
fi
export HOME=/config
export WINEPREFIX=/config/.wine
exec /opt/mt5_bridge_inner.sh
