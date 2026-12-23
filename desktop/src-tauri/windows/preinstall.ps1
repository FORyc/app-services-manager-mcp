param([Parameter(Mandatory = $true)][string]$InstallDir)

# 检查目标安装目录的 CLI。其他项目、端口或历史 PID 均不能证明进程属于本次安装。
$ErrorActionPreference = "Stop"
$paths = @("dist\cli.js", "_up_\_up_\dist\cli.js") | ForEach-Object {
  [regex]::Escape([IO.Path]::GetFullPath((Join-Path $InstallDir $_)))
}
$cliArgument = '^\s*(?:"[^"]+"|\S+)\s+(?:--[^\s"]+\s+)*"?(?:' + ($paths -join '|') + ')"?(?=\s|$)'
foreach ($proc in (Get-CimInstance Win32_Process -Filter "Name = 'node.exe'")) {
  if (([string]$proc.CommandLine).Replace('/', '\') -match $cliArgument) { exit 2 }
}
exit 0
