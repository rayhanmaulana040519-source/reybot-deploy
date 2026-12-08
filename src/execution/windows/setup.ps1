# REYBOT — the first thing the Windows guest runs, once, at the end of the
# unattended install (C:\OEM\install.bat calls this file).
#
# MT5 cannot start under Wine on the Linux host (its own "a debugger has been
# found" box), so the guest is where the terminal, Python and
# src/execution/mt5_adapter.py have to live. This script does only the part that
# has to happen inside the install: make the guest reachable, so everything else
# can be installed over SSH where a failure shows up in a log. Each step logs, and
# none of them aborts the others.

$ErrorActionPreference = 'Continue'
$log = 'C:\OEM\install.log'

function Note([string]$message) {
  Add-Content -Path $log -Value ('{0} {1}' -f (Get-Date).ToString('s'), $message)
}

Note 'oem setup start'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
New-Item -ItemType Directory -Force -Path 'C:\REYBOT' | Out-Null

# 1. Never sleep, hibernate or lock the desktop: the terminal's Python client
#    attaches to the terminal in an interactive session, and a locked console is
#    not one.
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0
powercfg /change monitor-timeout-ac 0
reg add 'HKEY_CURRENT_USER\Control Panel\Desktop' /v ScreenSaveActive /t REG_SZ /d 0 /f | Out-Null
Note 'power done'

# 2. The port docker-compose maps as 127.0.0.1:2222:22.
New-NetFirewallRule -DisplayName 'REYBOT SSH 22' -Direction Inbound -Action Allow `
  -Protocol TCP -LocalPort 22 -ErrorAction SilentlyContinue | Out-Null
Note 'firewall done'

# 3. OpenSSH Server. Windows 10 LTSC carries the client but not always the
#    server capability, so the upstream Win32-OpenSSH build is the fallback.
$capability = Get-WindowsCapability -Online -Name 'OpenSSH.Server*' -ErrorAction SilentlyContinue |
  Select-Object -First 1
if ($capability -and $capability.State -ne 'Installed') {
  try {
    Add-WindowsCapability -Online -Name $capability.Name -ErrorAction Stop | Out-Null
    Note ('capability installed: ' + $capability.Name)
  } catch {
    Note ('capability failed: ' + $_.Exception.Message)
  }
}
if (-not (Get-Service sshd -ErrorAction SilentlyContinue)) {
  try {
    Invoke-WebRequest -UseBasicParsing -TimeoutSec 300 `
      -Uri 'https://github.com/PowerShell/Win32-OpenSSH/releases/latest/download/OpenSSH-Win64.zip' `
      -OutFile 'C:\OEM\openssh.zip'
    Expand-Archive -Path 'C:\OEM\openssh.zip' -DestinationPath 'C:\OpenSSH' -Force
    & 'C:\OpenSSH\OpenSSH-Win64\Install-sshd.ps1'
    Note 'win32-openssh installed'
  } catch {
    Note ('win32-openssh failed: ' + $_.Exception.Message)
  }
}

# 4. The one public key in this repository (its private half stays on the host).
#    sshd on Windows reads it for the administrators group from this file.
$ssh = 'C:\ProgramData\ssh'
New-Item -ItemType Directory -Force -Path $ssh | Out-Null
Copy-Item 'C:\OEM\authorized_keys' -Destination (Join-Path $ssh 'administrators_authorized_keys') -Force
& icacls (Join-Path $ssh 'administrators_authorized_keys') /inheritance:r `
  /grant 'Administrators:F' /grant 'SYSTEM:F' | Out-Null
New-ItemProperty -Path 'HKLM:\SOFTWARE\OpenSSH' -Name DefaultShell `
  -Value 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' -PropertyType String -Force | Out-Null
Note 'key installed'

# 5. sshd now, and at every boot.
try {
  Set-Service sshd -StartupType Automatic -ErrorAction Stop
  Start-Service sshd -ErrorAction Stop
  Note 'sshd started'
} catch {
  Note ('sshd failed: ' + $_.Exception.Message)
}
Get-Service sshd -ErrorAction SilentlyContinue | ForEach-Object { Note ('sshd ' + $_.Status) }

# 6. Leave a note on the shared folder (drive Z:) so the host sees the guest up.
$address = (Get-NetIPAddress -AddressFamily IPv4 |
  Where-Object { $_.IPAddress -notlike '127.*' } | Select-Object -First 1).IPAddress
Note ('ip ' + $address)
if (Test-Path 'Z:\') {
  ('ready {0} {1}' -f (Get-Date).ToString('s'), $address) | Set-Content -Path 'Z:\win-ready.txt'
  Note 'marker written to Z:'
}
Note 'oem setup end'
