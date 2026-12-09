# REYBOT — the adapter's entry point inside the Windows guest.
#
# src/execution/mt5_adapter.py is the same file the Linux bridge ran; here it
# imports the real MetaTrader5 package and attaches to terminal64.exe in this
# session instead of reaching a Wine prefix over RPyC.
#
# Values come from C:\REYBOT\mt5.env, which is written on the host and is never
# in the repository: MT5_LOGIN, MT5_PASSWORD, MT5_SERVER (one of
# HFMarketsGlobal-Live1 … Live20), MT5_TERMINAL_PATH, MT5_SYMBOL, USC_TO_IDR
# and the Telegram pair. MT5_LIVE_ARMED is read here too and stays false until
# the operator arms it — an order leaves only when it is exactly "true".
#
# The state file goes to the shared folder, so the Linux stack reads the same
# book this adapter trades. It is addressed by its UNC path, not as Z: — a drive
# letter is per logon session, and the scheduled task does not run in the session
# that maps it.

$ErrorActionPreference = 'Continue'
$root = 'C:\REYBOT'
$log = Join-Path $root 'mt5-adapter.log'
$share = '\\host.lan\Data'

$env:REYBOT_STATE_DIR = $share
$env:PYTHONUTF8 = '1'
# the single-book defaults follow the first book this terminal trades
$env:MT5_POLICY_PATH = Join-Path $root 'risk_policy_cent_xau.json'
$env:MT5_SYMBOL = 'XAUUSDc'
$env:MT5_LIVE_ARMED = 'false'

# Three books on this terminal: the USDSGDc book was removed on the operator's
# order of 2026-12-09. Its policy and state file are gone too; the three gold
# books run book one's four rules on their own symbol.
$env:MT5_BOOKS = '[{"symbol":"XAUUSDc","policy":"C:\\REYBOT\\risk_policy_cent_xau.json","state":"mt5-state.json","brain":true},{"symbol":"XAUUSD247c","policy":"C:\\REYBOT\\risk_policy_cent_xau247.json","state":"mt5-state-247.json","brain":true},{"symbol":"XAUEURc","policy":"C:\\REYBOT\\risk_policy_cent_xaueur.json","state":"mt5-state-xaueur.json","brain":true}]'

if (-not (Test-Path $share)) {
  & net use $share /persistent:yes 2>&1 | Out-Null
  Start-Sleep -Seconds 2
}
if (-not (Test-Path $share)) {
  # Windows PowerShell reads a .ps1 as ANSI unless it has a BOM, so every string
  # in this file stays in plain ASCII.
  ("{0} shared folder is not reachable - adapter stays off" -f (Get-Date).ToString('s')) | Add-Content -Path $log
  return
}

$envFile = Join-Path $root 'mt5.env'
if (Test-Path $envFile) {
  foreach ($line in Get-Content $envFile) {
    if ($line -match '^\s*#' -or $line -notmatch '=') { continue }
    $name, $value = $line.Split('=', 2)
    [Environment]::SetEnvironmentVariable($name.Trim(), $value.Trim(), 'Process')
  }
}

# the policy document is copied beside the adapter, so a restart needs nothing
# mt5.env carries the terminal's login and the arm line; the process-wide
# default symbol is set after that file so it is the first book, not the gold
# symbol that file happened to carry
$env:MT5_SYMBOL = 'XAUUSDc'
$env:MT5_POLICY_PATH = Join-Path $root 'risk_policy_cent_xau.json'
$policy = Join-Path $root 'risk_policy_cent_xau.json'
if (-not (Test-Path $policy)) { Copy-Item (Join-Path $share 'risk_policy_cent_xau.json') -Destination $policy -Force }

$python = 'C:\Program Files\Python311\python.exe'
if (-not (Test-Path $python)) { $python = 'python' }

# Every unexplained exit code 1 seen on 2026-12-09 (six times) left nothing in the
# log: the adapter's own log holds stdout, so a crash that prints only to stderr
# was invisible. stderr now goes to its own file, and faulthandler dumps a Python
# stack on a fatal signal, so the next exit explains itself.
$crash = Join-Path $root 'mt5-crash.log'

("{0} adapter start" -f (Get-Date).ToString('s')) | Add-Content -Path $log
& $python -X faulthandler -u (Join-Path $root 'mt5_adapter.py') 2>> $crash |
  ForEach-Object { $_ | Tee-Object -FilePath $log -Append }
("{0} adapter exit {1}" -f (Get-Date).ToString('s'), $LASTEXITCODE) |
  Add-Content -Path $log
