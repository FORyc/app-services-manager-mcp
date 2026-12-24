param([Parameter(Mandatory = $true)][string]$InstallDir)

# 检查目标安装目录的 CLI。其他项目、端口或历史 PID 均不能证明进程属于本次安装。
$ErrorActionPreference = "Stop"
$paths = @("dist\cli.js", "_up_\_up_\dist\cli.js") | ForEach-Object {
  [IO.Path]::GetFullPath((Join-Path $InstallDir $_))
}
# 短路径和长路径可以指向同一脚本。只解析 Node 的脚本位置，忽略后续业务参数。
$cliArgument = '^\s*(?:"[^"]+"|\S+)\s+(?:--[^\s"]+\s+)*(?:"(?<script>[^"]+\\cli\.js)"|(?<script>[^\s"]+\\cli\.js))(?=\s|$)'
foreach ($proc in (Get-CimInstance Win32_Process -Filter "Name = 'node.exe'")) {
  if (([string]$proc.CommandLine).Replace('/', '\') -notmatch $cliArgument) { continue }
  $scriptPath = $Matches['script']
  if ([IO.Path]::IsPathRooted($scriptPath) -and $paths -contains [IO.Path]::GetFullPath($scriptPath)) { exit 2 }
}
exit 0
