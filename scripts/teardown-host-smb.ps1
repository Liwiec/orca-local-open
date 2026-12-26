<#
.SYNOPSIS
  Remove the Tailscale SMB shares and firewall rule created by setup-host-smb.ps1.
  Optionally remove the dedicated local user account with -RemoveUser.

.EXAMPLE
  .\scripts\teardown-host-smb.ps1 -ShareNames @("DataD", "DataE")
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [Parameter(Mandatory = $true)]
  [string[]]$ShareNames,

  [string]$RemoveUser
)

$ErrorActionPreference = 'Stop'

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw "Please run this script in an elevated (Administrator) PowerShell window."
}

$ruleName = "Orca-Tailscale-SMB-In-Allow-Laptop"
if (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue) {
  if ($PSCmdlet.ShouldProcess($ruleName, "Remove firewall rule")) {
    Remove-NetFirewallRule -DisplayName $ruleName
    Write-Host "Removed firewall rule: $ruleName"
  }
}

foreach ($name in $ShareNames) {
  if (Get-SmbShare -Name $name -ErrorAction SilentlyContinue) {
    if ($PSCmdlet.ShouldProcess($name, "Remove SMB share")) {
      Remove-SmbShare -Name $name -Force
      Write-Host "Removed SMB share: $name"
    }
  }
}

if ($RemoveUser) {
  if (Get-LocalUser -Name $RemoveUser -ErrorAction SilentlyContinue) {
    if ($PSCmdlet.ShouldProcess($RemoveUser, "Remove local user account")) {
      Remove-LocalUser -Name $RemoveUser
      Write-Host "Removed local user: $RemoveUser"
    }
  }
}

Write-Host "Teardown complete." -ForegroundColor Green
