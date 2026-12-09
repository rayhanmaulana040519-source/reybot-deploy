@echo off
REM REYBOT - keep the MT5 adapter alive in the Windows guest.
REM
REM The adapter is the only process that talks to terminal64.exe, and the
REM scheduled task only starts it at logon, so an exit (code 1, seen several
REM times on 2026-12-09 with no traceback in the log) left every book frozen
REM until a manual start. This loops: if python.exe is not running it starts the
REM adapter again, then waits thirty seconds and checks again.
REM
REM Start it once with schtasks /run /tn REYBOT_WATCHDOG, and it stays up.
REM
REM The label is the loop. Without it "goto :loop" answered "cannot find the
REM batch label" and the script ended after one pass, so the task reported
REM Last Result 1 and the adapter sat dead until someone started it by hand.

:loop
tasklist /fi "imagename eq python.exe" 2>nul | find /i "python.exe" >nul
if errorlevel 1 (
  start "" /min powershell -ExecutionPolicy Bypass -NoProfile -File C:\REYBOT\run-mt5.ps1
)

REM ping is the wait here: timeout needs an interactive stdin, which an SSH
REM session does not give it
ping -n 31 127.0.0.1 >nul
goto :loop
