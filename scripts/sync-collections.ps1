<#
.SYNOPSIS
  Sends your Steam collections to a Backlog Roulette server.

.DESCRIPTION
  Steam keeps library collections only on the PC, in
  Steam\userdata\<accountid>\config\cloudstorage\cloud-storage-namespace-1.json.
  This script uploads that file to the server's /api/collections/import endpoint,
  only when it has changed since the last upload.

  First run, to save the settings and add a scheduled task (at logon + hourly):
    .\sync-collections.ps1 -ServerUrl http://192.168.1.10:8080 -Token <SYNC_TOKEN> -Install

  Later, run by hand (uses the saved settings):
    .\sync-collections.ps1 [-Force]

  Settings are saved in %LOCALAPPDATA%\BacklogRoulette\config.json, readable only by you.
#>
[CmdletBinding()]
param(
  [string]$ServerUrl,
  [string]$Token,
  [string]$SteamRoot = (Join-Path ${env:ProgramFiles(x86)} 'Steam'),
  [string]$AccountId,
  [switch]$Force,
  [switch]$Install,
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$stateDir = Join-Path $env:LOCALAPPDATA 'BacklogRoulette'
$configFile = Join-Path $stateDir 'config.json'
$stateFile = Join-Path $stateDir 'last-sync.txt'
$taskName = 'Backlog Roulette collections sync'
New-Item -ItemType Directory -Force -Path $stateDir | Out-Null

if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
  Remove-Item $configFile, $stateFile -ErrorAction SilentlyContinue
  Write-Host 'Removed the scheduled task and saved settings.'
  return
}

# Saved settings fill in anything not given on the command line.
if (Test-Path $configFile) {
  $saved = Get-Content $configFile -Raw | ConvertFrom-Json
  if (-not $ServerUrl) { $ServerUrl = $saved.ServerUrl }
  if (-not $Token) { $Token = $saved.Token }
  if (-not $AccountId -and $saved.AccountId) { $AccountId = $saved.AccountId }
  if ($saved.SteamRoot -and -not $PSBoundParameters.ContainsKey('SteamRoot')) { $SteamRoot = $saved.SteamRoot }
}
if (-not $ServerUrl -or -not $Token) {
  throw 'Give -ServerUrl and -Token (the server''s SYNC_TOKEN) the first time.'
}
$ServerUrl = $ServerUrl.TrimEnd('/')

# Find the collections file. With several Steam accounts on the PC, take the biggest file
# unless -AccountId says which one.
$userdata = Join-Path $SteamRoot 'userdata'
$candidates = Get-ChildItem $userdata -Directory |
  Where-Object { -not $AccountId -or $_.Name -eq $AccountId } |
  ForEach-Object { Get-Item (Join-Path $_.FullName 'config\cloudstorage\cloud-storage-namespace-1.json') -ErrorAction SilentlyContinue } |
  Where-Object { $_ } |
  Sort-Object Length -Descending
if (-not $candidates) { throw "No collections file under $userdata" }
$file = @($candidates)[0]
$account = $file.Directory.Parent.Parent.Name
$steamId64 = [int64]76561197960265728 + [int64]$account

if ($Install) {
  @{ ServerUrl = $ServerUrl; Token = $Token; AccountId = $account; SteamRoot = $SteamRoot } |
    ConvertTo-Json | Set-Content -Path $configFile -Encoding utf8
  # Only the current user may read the saved token.
  icacls $configFile /inheritance:r /grant:r "$($env:USERNAME):(R,W)" | Out-Null

  # conhost --headless: -WindowStyle Hidden alone still flashes a Windows Terminal window.
  $action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" `
    -Argument "--headless powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$PSCommandPath`""
  $triggers = @(
    (New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME),
    (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Hours 1))
  )
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -DontStopIfGoingOnBatteries -AllowStartIfOnBatteries
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $triggers -Settings $settings -Force | Out-Null
  Write-Host "Saved settings and added the scheduled task '$taskName'."
  $Force = $true
}

$stamp = $file.LastWriteTimeUtc.Ticks.ToString()
if (-not $Force -and (Test-Path $stateFile) -and ((Get-Content $stateFile -Raw).Trim() -eq $stamp)) {
  Write-Verbose 'Collections unchanged since the last sync.'
  return
}

$result = Invoke-RestMethod -Method Post -Uri "$ServerUrl/api/collections/import?steamid=$steamId64" `
  -Headers @{ Authorization = "Bearer $Token" } -ContentType 'application/json' -InFile $file.FullName
Set-Content -Path $stateFile -Value $stamp
Write-Host "Synced $($result.imported) collections from account $account."
