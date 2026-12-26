<#
.SYNOPSIS
  Configure hardened Tailscale-only SMB 3 file sharing on the Windows host.
  Review every line before running in an elevated PowerShell prompt.

.EXAMPLE
  # Run as Administrator on the remote host:
  .\scripts\setup-host-smb.ps1 `
    -ClientTailscaleIp "100.64.0.20" `
    -ShareUser "orca-smb" `
    -Shares @{ DataD = "D:\"; DataE = "E:\" }
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [Parameter(Mandatory = $true)]
  [ValidatePattern('^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$')]
  [string]$ClientTailscaleIp,

  [Parameter(Mandatory = $true)]
  [ValidatePattern('^[a-zA-Z0-9._-]{3,20}$')]
  [string]$ShareUser,

  [Parameter(Mandatory = $true)]
  [hashtable]$Shares,

  [switch]$ReadOnly
)

$ErrorActionPreference = 'Stop'

# Verify Administrator privilege
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw "Please run this script in an elevated (Administrator) PowerShell window."
}

# Refuse sharing the system drive root or Windows folder
foreach ($kv in $Shares.GetEnumerator()) {
  $resolved = [System.IO.Path]::GetFullPath($kv.Value)
  if ($resolved -match '^[Cc]:\\?$' -or $resolved -match '^[Cc]:\\Windows(\\|$)') {
    throw "Refused unsafe share path '$resolved'. Share data drives or specific user subdirectories instead of C:\ or C:\Windows."
  }
  if (-not (Test-Path -LiteralPath $resolved -PathType Container)) {
    throw "Share target directory does not exist: $resolved"
  }
}

Write-Host "=== 1. Ensure dedicated non-admin local account: $ShareUser ===" -ForegroundColor Cyan
$existingUser = Get-LocalUser -Name $ShareUser -ErrorAction SilentlyContinue
if (-not $existingUser) {
  $pwd = Read-Host -Prompt "Enter a strong password for new local SMB user '$ShareUser'" -AsSecureString
  if ($PSCmdlet.ShouldProcess($ShareUser, "Create non-admin local user")) {
    New-LocalUser -Name $ShareUser -Password $pwd -AccountNeverExpires -PasswordNeverExpires:$false -UserMayNotChangePassword -Description "Dedicated non-admin account for Tailscale SMB access" | Out-Null
    # Ensure NOT in Administrators; Users group is sufficient for explicit share ACLs
    Remove-LocalGroupMember -Group "Administrators" -Member $ShareUser -ErrorAction SilentlyContinue
  }
} else {
  Write-Host "Local user '$ShareUser' already exists; reusing it."
}

Write-Host "=== 2. Harden SMB server (disable SMBv1, require SMB 3 encryption) ===" -ForegroundColor Cyan
if ($PSCmdlet.ShouldProcess("SMB Server Configuration", "Disable SMB1 and require SMB3 encryption")) {
  Set-SmbServerConfiguration -EnableSMB1Protocol $false -EncryptData $true -RejectUnencryptedAccess $true -Force
}

Write-Host "=== 3. Create encrypted SMB shares ===" -ForegroundColor Cyan
foreach ($kv in $Shares.GetEnumerator()) {
  $shareName = [string]$kv.Key
  $sharePath = [System.IO.Path]::GetFullPath([string]$kv.Value)
  if ($PSCmdlet.ShouldProcess("$shareName -> $sharePath", "Create/update encrypted SMB share")) {
    $existingShare = Get-SmbShare -Name $shareName -ErrorAction SilentlyContinue
    if ($existingShare) {
      Remove-SmbShare -Name $shareName -Force
    }
    if ($ReadOnly) {
      New-SmbShare -Name $shareName -Path $sharePath -ReadAccess $ShareUser -EncryptData $true | Out-Null
    } else {
      New-SmbShare -Name $shareName -Path $sharePath -ChangeAccess $ShareUser -EncryptData $true | Out-Null
    }
    # Grant matching NTFS permissions to the dedicated user
    $right = if ($ReadOnly) { "(OI)(CI)RX" } else { "(OI)(CI)M" }
    & icacls.exe $sharePath /grant "${ShareUser}:${right}" /T /C /Q | Out-Null
    Write-Host "  Shared $shareName => $sharePath (user=$ShareUser, ReadOnly=$($ReadOnly.IsPresent), Encrypted=True)"
  }
}

Write-Host "=== 4. Lock Windows Firewall TCP 445 strictly to $ClientTailscaleIp ===" -ForegroundColor Cyan
$ruleName = "Orca-Tailscale-SMB-In-Allow-Laptop"
if ($PSCmdlet.ShouldProcess($ruleName, "Restrict TCP 445 inbound to $ClientTailscaleIp only")) {
  # Disable broad built-in File and Printer Sharing SMB-In rules so LAN devices cannot probe 445
  Get-NetFirewallRule -DisplayGroup "File and Printer Sharing" -ErrorAction SilentlyContinue |
    Where-Object { $_.Direction -eq 'Inbound' } |
    Disable-NetFirewallRule -ErrorAction SilentlyContinue

  $oldRule = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
  if ($oldRule) { Remove-NetFirewallRule -DisplayName $ruleName }

  New-NetFirewallRule `
    -DisplayName $ruleName `
    -Direction Inbound `
    -Action Allow `
    -Protocol TCP `
    -LocalPort 445 `
    -RemoteAddress $ClientTailscaleIp `
    -Profile Any `
    -Description "Allow SMB 445 strictly from the paired laptop Tailscale IP ($ClientTailscaleIp)." | Out-Null
}

Write-Host ""
Write-Host "Done. Next on your laptop, store credentials once (never inside Orca):" -ForegroundColor Green
Write-Host "  cmdkey /add:<HOST_TAILSCALE_IP> /user:<HOST_NAME>\$ShareUser /pass" -ForegroundColor Yellow
