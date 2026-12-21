# NSIS PREINSTALL helper. Must never delete %USERPROFILE%\.app-services-manager-mcp user data.
$ErrorActionPreference = "SilentlyContinue"

function Stop-PidTree([int]$procId) {
  if ($procId -le 4) { return }
  cmd /c "taskkill /F /PID $procId /T" | Out-Null
  Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
}

function Get-PidsListeningOnPort([int]$port) {
  $found = @()
  try {
    $found += @(
      Get-NetTCPConnection -LocalPort $port -ErrorAction SilentlyContinue |
        Select-Object -ExpandProperty OwningProcess -Unique
    )
  } catch {}
  try {
    foreach ($line in (netstat -ano)) {
      if ($line -notmatch ":$port\s") { continue }
      $parts = ($line -split "\s+") | Where-Object { $_ }
      if ($parts.Count -ge 5 -and $parts[-1] -match "^\d+$") {
        $found += [int]$parts[-1]
      }
    }
  } catch {}
  @($found | Where-Object { $_ -and $_ -gt 4 } | Select-Object -Unique)
}

function Test-AsmNodeCommandLine([string]$cmd) {
  if ([string]::IsNullOrWhiteSpace($cmd)) { return $false }
  $c = $cmd.ToLowerInvariant()
  $markers = @(
    "app-services-manager-mcp",
    "asm-mcp",
    "spring-mcp",
    "spring-boot-mcp",
    "app services manager mcp",
    "_up_\_up_\dist",
    "_up_/_up_/dist"
  )
  foreach ($m in $markers) {
    if ($c.Contains($m.ToLowerInvariant())) { return $true }
  }
  $hasCli = $c.Contains("dist\cli.js") -or $c.Contains("dist/cli.js")
  $hasDaemon = $c.Contains("47891") -or $c.Contains(" daemon")
  return ($hasCli -and $hasDaemon)
}

function Stop-AsmDaemon {
  try {
    Invoke-WebRequest -UseBasicParsing -Method POST -Uri "http://127.0.0.1:47891/api/shutdown" -TimeoutSec 3 | Out-Null
  } catch {}

  $deadline = (Get-Date).AddSeconds(5)
  while ((Get-Date) -lt $deadline) {
    $alive = $false
    try {
      $resp = Invoke-WebRequest -UseBasicParsing -Method GET -Uri "http://127.0.0.1:47891/api/health" -TimeoutSec 1
      if ($resp -and $resp.StatusCode -ge 200) { $alive = $true }
    } catch {
      break
    }
    if (-not $alive) { break }
    Start-Sleep -Milliseconds 200
  }

  foreach ($procId in (Get-PidsListeningOnPort 47891)) {
    Stop-PidTree $procId
  }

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
          Stop-PidTree ([int]$json.pid)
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

function Stop-AsmNodeLockingDist {
  $installRoots = @(
    (Join-Path $env:LOCALAPPDATA "App Services Manager MCP"),
    (Join-Path $env:LOCALAPPDATA "Spring Boot MCP")
  )
  if ($env:ProgramFiles) {
    $installRoots += (Join-Path $env:ProgramFiles "App Services Manager MCP")
    $installRoots += (Join-Path $env:ProgramFiles "Spring Boot MCP")
  }
  $rootNorm = @()
  foreach ($root in $installRoots) {
    $rootNorm += $root.ToLowerInvariant()
  }

  try {
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
      $cmd = [string]$_.CommandLine
      $exe = [string]$_.ExecutablePath
      $match = Test-AsmNodeCommandLine $cmd
      if (-not $match -and $exe) {
        $el = $exe.ToLowerInvariant()
        foreach ($root in $rootNorm) {
          if ($root -and $el.StartsWith($root)) { $match = $true; break }
        }
      }
      if (-not $match -and $cmd) {
        $cl = $cmd.ToLowerInvariant()
        foreach ($root in $rootNorm) {
          if ($root -and $cl.Contains($root)) { $match = $true; break }
        }
      }
      if ($match) {
        Stop-PidTree ([int]$_.ProcessId)
      }
    }
  } catch {}
}

function Wait-InstallDistUnlocked {
  $candidates = @(
    (Join-Path $env:LOCALAPPDATA "App Services Manager MCP\_up_\_up_\dist\cli.js"),
    (Join-Path $env:LOCALAPPDATA "App Services Manager MCP\dist\cli.js"),
    (Join-Path $env:LOCALAPPDATA "Spring Boot MCP\_up_\_up_\dist\cli.js"),
    (Join-Path $env:LOCALAPPDATA "Spring Boot MCP\dist\cli.js")
  )
  $deadline = (Get-Date).AddSeconds(8)
  foreach ($path in $candidates) {
    if (-not (Test-Path -LiteralPath $path)) { continue }
    while ((Get-Date) -lt $deadline) {
      try {
        $fs = [IO.File]::Open($path, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
        $fs.Close()
        break
      } catch {
        Start-Sleep -Milliseconds 250
      }
    }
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
Stop-AsmNodeLockingDist
Wait-InstallDistUnlocked
Start-Sleep -Milliseconds 400
Stop-AsmDesktopShells
Stop-AsmNodeLockingDist
Uninstall-LegacyProduct "App Services Manager MCP"
Uninstall-LegacyProduct "Spring Boot MCP"
