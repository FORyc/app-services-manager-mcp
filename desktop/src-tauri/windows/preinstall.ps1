# NSIS PREINSTALL helper. Must never delete %USERPROFILE%\.app-services-manager-mcp user data.
$ErrorActionPreference = "SilentlyContinue"

function Stop-AsmDaemon {
  try {
    Invoke-WebRequest -UseBasicParsing -Method POST -Uri "http://127.0.0.1:47891/api/shutdown" -TimeoutSec 3 | Out-Null
  } catch {}

  $homeDir = [Environment]::GetFolderPath("UserProfile")
  $stateDirs = @(
    (Join-Path $homeDir ".app-services-manager-mcp"),
    (Join-Path $homeDir ".spring-mcp")
  )
  foreach ($dir in $stateDirs) {
    foreach ($name in @("daemon.json", "state.json")) {
      $file = Join-Path $dir $name
      if (-not (Test-Path -LiteralPath $file)) { continue }
      try {
        $json = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
        if ($json.pid -and [int]$json.pid -gt 0) {
          Stop-Process -Id ([int]$json.pid) -Force -ErrorAction SilentlyContinue
        }
      } catch {}
    }
  }
}

function Stop-AsmDesktopShells {
  $names = @(
    "app-services-manager-mcp-desktop",
    "App Services Manager MCP",
    "spring-boot-mcp-desktop",
    "Spring Boot MCP"
  )
  foreach ($name in $names) {
    Get-Process -Name $name -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    cmd /c "taskkill /F /IM `"$name.exe`" /T" | Out-Null
  }
}

function Uninstall-LegacyProduct([string]$displayName) {
  $roots = @(
    "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall",
    "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall",
    "HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"
  )
  foreach ($root in $roots) {
    if (-not (Test-Path -LiteralPath $root)) { continue }
    Get-ChildItem -LiteralPath $root -ErrorAction SilentlyContinue | ForEach-Object {
      try {
        $props = Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue
        if ($null -eq $props) { return }
        $name = [string]$props.DisplayName
        if ([string]::IsNullOrWhiteSpace($name)) { return }
        if ($name -ne $displayName -and -not $name.StartsWith($displayName)) { return }
        $uninstall = [string]$props.QuietUninstallString
        if ([string]::IsNullOrWhiteSpace($uninstall)) {
          $uninstall = [string]$props.UninstallString
        }
        if ([string]::IsNullOrWhiteSpace($uninstall)) { return }
        if ($uninstall -notmatch '/S(\s|$)' -and $uninstall -notmatch '/quiet' -and $uninstall -notmatch '/qn') {
          $uninstall = "$uninstall /S"
        }
        cmd /c $uninstall | Out-Null
      } catch {}
    }
  }
}

Stop-AsmDesktopShells
Stop-AsmDaemon
Start-Sleep -Milliseconds 400
Stop-AsmDesktopShells
Uninstall-LegacyProduct "App Services Manager MCP"
Uninstall-LegacyProduct "Spring Boot MCP"
