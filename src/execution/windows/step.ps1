# REYBOT — the step the Windows guest runs from the shared folder (drive Z:)
# when the host has something to do inside it. The host writes this file plus
# step.ps1 into ./state/mt5-share, presses Win+R and types Z:\go.bat; go.bat runs
# this script and leaves its transcript on Z:\step.log.
#
# It only makes the guest reachable over SSH and reports what it finds, so MT5 and
# its Python client can then be installed from the host where each error is
# visible (src/execution/windows/install-mt5.ps1).

$ErrorActionPreference = 'Continue'
$log = 'Z:\step.log'

function Note([string]$message) {
  $line = '{0} {1}' -f (Get-Date).ToString('s'), $message
  Write-Host $line
  Add-Content -Path $log -Value $line
}

Set-Content -Path $log -Value ('step start ' + (Get-Date).ToString('s'))
Note ('whoami ' + (whoami))
Note ('shell ' + $PSVersionTable.PSVersion)

# 1. Trust the shared folder's host, so the Run box stops asking whether a
#    script on Z: is safe to start.
reg add 'HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings\ZoneMap\UNC\host.lan' `
  /v '*' /d 1 /f | Out-Null
reg add 'HKCU\Software\Microsoft\Windows\CurrentVersion\Policies\Associations' `
  /v LowRiskFileTypes /d '.bat;.cmd;.exe;.ps1' /f | Out-Null
Note 'zones set'

# 2. Does the guest have the internet it needs for python.org and HFM?
try {
  $head = Invoke-WebRequest -UseBasicParsing -TimeoutSec 25 -Method Head -Uri 'https://www.python.org/ftp/python/'
  Note ('net python.org ' + $head.StatusCode)
} catch {
  Note ('net python.org failed ' + $_.Exception.Message)
}
try {
  $hfm = Invoke-WebRequest -UseBasicParsing -TimeoutSec 25 -Method Head `
    -Uri 'https://download.terminal.free/cdn/web/12018/mt5/hfmarketsglobal5setup.exe'
  Note ('net terminal.free ' + $hfm.StatusCode)
} catch {
  Note ('net terminal.free failed ' + $_.Exception.Message)
}

# 3. OpenSSH Server: the capability on a full image, the upstream build
#    otherwise (LTSC evaluation media carries the client only).
$capability = Get-WindowsCapability -Online -Name 'OpenSSH.Server*' -ErrorAction SilentlyContinue |
  Select-Object -First 1
if ($capability) { Note ('capability ' + $capability.Name + ' ' + $capability.State) }
else { Note 'capability none' }
if ($capability -and $capability.State -ne 'Installed') {
  try {
    Add-WindowsCapability -Online -Name $capability.Name -ErrorAction Stop | Out-Null
    Note 'capability installed'
  } catch {
    Note ('capability failed ' + $_.Exception.Message)
  }
}
if (-not (Get-Service sshd -ErrorAction SilentlyContinue)) {
  try {
    Invoke-WebRequest -UseBasicParsing -TimeoutSec 300 `
      -Uri 'https://github.com/PowerShell/Win32-OpenSSH/releases/latest/download/OpenSSH-Win64.zip' `
      -OutFile 'Z:\openssh.zip'
    Expand-Archive -Path 'Z:\openssh.zip' -DestinationPath 'C:\OpenSSH' -Force
    & powershell -ExecutionPolicy Bypass -NoProfile -File 'C:\OpenSSH\OpenSSH-Win64\Install-sshd.ps1'
    Note 'win32-openssh installed'
  } catch {
    Note ('openssh failed ' + $_.Exception.Message)
  }
}

# 4. The one public key of this repository, for the administrators group.
$ssh = 'C:\ProgramData\ssh'
New-Item -ItemType Directory -Force -Path $ssh | Out-Null
Copy-Item 'Z:\authorized_keys' -Destination (Join-Path $ssh 'administrators_authorized_keys') -Force
& icacls (Join-Path $ssh 'administrators_authorized_keys') /inheritance:r `
  /grant 'Administrators:F' /grant 'SYSTEM:F' | Out-Null
New-ItemProperty -Path 'HKLM:\SOFTWARE\OpenSSH' -Name DefaultShell `
  -Value 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' -PropertyType String -Force | Out-Null
Note 'key installed'

# 5. sshd, now and at every boot, plus the firewall rule for the mapped port.
New-NetFirewallRule -DisplayName 'REYBOT SSH 22' -Direction Inbound -Action Allow `
  -Protocol TCP -LocalPort 22 -ErrorAction SilentlyContinue | Out-Null
try {
  Set-Service sshd -StartupType Automatic -ErrorAction Stop
  Start-Service sshd -ErrorAction Stop
} catch {
  Note ('sshd failed ' + $_.Exception.Message)
}
Get-Service sshd -ErrorAction SilentlyContinue | ForEach-Object { Note ('sshd ' + $_.Status) }
try {
  $probe = Test-NetConnection -ComputerName 127.0.0.1 -Port 22 -WarningAction SilentlyContinue
  Note ('port22 ' + $probe.TcpTestSucceeded)
} catch {
  Note ('port22 failed ' + $_.Exception.Message)
}

Note 'step end'
