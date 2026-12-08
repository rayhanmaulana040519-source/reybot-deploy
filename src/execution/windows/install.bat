@echo off
REM REYBOT — the one hook the unattended Windows install runs: docker mounts
REM src/execution/windows at C:\OEM, copies it and runs this file at the last
REM step. Keep it dumb. It only makes the guest reachable (firewall, OpenSSH and
REM the public key in authorized_keys) and logs what happened, because MT5,
REM Python and src/execution/mt5_adapter.py are then installed over SSH, where a
REM failure is visible instead of silent.
powershell -ExecutionPolicy Bypass -NoProfile -File C:\OEM\setup.ps1 >> C:\OEM\install.log 2>&1
exit /b 0
