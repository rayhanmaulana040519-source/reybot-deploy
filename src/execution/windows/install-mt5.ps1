# REYBOT — the terminal and its Python client, installed inside the Windows
# guest over SSH (first boot only makes the guest reachable).
#
#   ssh -i ~/.ssh/mt5vm -p 2222 Docker@127.0.0.1 "powershell -File C:\REYBOT\install-mt5.ps1"
#
# MT5 is HFM's own build, because only that one carries HFM's servers
# (HFMarketsGlobal-Live1 … Live20, HFMarketsGlobal-Demo); the generic MetaQuotes
# terminal has none of them. Nothing here trades: the adapter only sends an order
# when MT5_LIVE_ARMED is exactly "true".

$ErrorActionPreference = 'Continue'
Start-Transcript -Path 'C:\REYBOT\install-mt5.log' -Append | Out-Null

function Step([string]$text) { Write-Host ('=== ' + $text) }

# 1. Python: an interpreter the MetaTrader5 wheel supports (cp311), all users,
#    on PATH so a scheduled task can find it.
Step 'python'
$python = 'C:\Program Files\Python311\python.exe'
if (-not (Test-Path $python)) {
  $installer = 'C:\REYBOT\python-3.11.9-amd64.exe'
  Invoke-WebRequest -UseBasicParsing -TimeoutSec 600 `
    -Uri 'https://www.python.org/ftp/python/3.11.9/python-3.11.9-amd64.exe' -OutFile $installer
  Start-Process -FilePath $installer -Wait -ArgumentList `
    '/quiet InstallAllUsers=1 PrependPath=1 Include_pip=1 Include_test=0'
}
if (Test-Path $python) { & $python --version } else { Write-Host 'python missing' }

# 2. The client package. numpy first, and it must stay on 1.x: MetaTrader5
#    5.0.45 was compiled against numpy 1.x, so numpy 2 answers
#    `AttributeError: _ARRAY_API not found` on import.
Step 'pip'
& $python -m pip install --no-cache-dir --disable-pip-version-check 'numpy>=1.26,<2'
& $python -m pip install --no-cache-dir --disable-pip-version-check 'MetaTrader5==5.0.45'
& $python -c "import MetaTrader5 as m, numpy as n; print('MetaTrader5', m.__version__, 'numpy', n.__version__)"

# 3. HFM's terminal, silently, from HFM's own installer.
Step 'mt5'
$terminal = 'C:\Program Files\HFM MetaTrader 5\terminal64.exe'
if (-not (Test-Path $terminal)) {
  $setup = 'C:\REYBOT\hfm5setup.exe'
  Invoke-WebRequest -UseBasicParsing -TimeoutSec 600 `
    -Uri 'https://download.terminal.free/cdn/web/12018/mt5/hfmarketsglobal5setup.exe' -OutFile $setup
  Start-Process -FilePath $setup -ArgumentList '/auto' -Wait
  Start-Sleep -Seconds 20
}
Get-ChildItem 'C:\Program Files' -Directory | Where-Object { Test-Path (Join-Path $_.FullName 'terminal64.exe') } |
  ForEach-Object { Write-Host ('terminal at ' + $_.FullName) }

# 4. Allow algo trading for this account, which the Python client needs before
#    any order_send is accepted, and keep the terminal out of the way of a
#    headless session: it runs on the desktop session the install created.
Step 'settings'
$common = Join-Path $env:APPDATA 'MetaTrader 5\config\common.ini'
if (Test-Path $common) {
  Get-Content $common | Set-Content ($common + '.bak')
  (Get-Content $common) -replace '^AllowLiveTrading=.*', 'AllowLiveTrading=1' |
    Set-Content $common
  Add-Content $common "`r`n[Experts]`r`nEnabled=1"
}

# 5. The adapter at every logon, restarted if it falls over, so the guest keeps
#    trading the book after a reboot without anyone sitting at the desktop.
Step 'task'
$action = New-ScheduledTaskAction -Execute 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' `
  -Argument '-ExecutionPolicy Bypass -NoProfile -WindowStyle Hidden -File C:\REYBOT\run-mt5.ps1' `
  -WorkingDirectory 'C:\REYBOT'
$trigger = New-ScheduledTaskTrigger -AtLogOn -User 'Docker'
$settings = New-ScheduledTaskSettingsSet -RestartCount 99 -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit (New-TimeSpan -Days 30) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName 'REYBOT MT5' -Action $action -Trigger $trigger -Settings $settings `
  -User 'Docker' -RunLevel Highest -Force | Out-Null
Start-ScheduledTask -TaskName 'REYBOT MT5'
Get-ScheduledTask -TaskName 'REYBOT MT5' | ForEach-Object { Write-Host ('task ' + $_.State) }

Stop-Transcript | Out-Null
