!define ASM_HOOK_DIR "${__FILEDIR__}"

; 当前产品交给 Tauri 的维护页处理；旧品牌使用独立目录和卸载记录。
; 交互维护页可能先运行旧卸载器，因此进入向导和最终写入前都检查目标。
!define MUI_CUSTOMFUNCTION_GUIINIT CheckAsmInstallDirectory
Function CheckAsmInstallDirectory
  IfFileExists "$INSTDIR\spring-boot-mcp-desktop.exe" legacy_product
  IfFileExists "$INSTDIR\Spring Boot MCP.exe" legacy_product check_cli
  legacy_product:
    MessageBox MB_ICONSTOP "此目录包含旧版 Spring Boot MCP。请选择 App Services Manager MCP 的独立安装目录。" /SD IDOK
    SetErrorLevel 2
    Quit
  check_cli:
  IfFileExists "$INSTDIR\dist\cli.js" check_process
  IfFileExists "$INSTDIR\_up_\_up_\dist\cli.js" check_process preinstall_done
  check_process:
  InitPluginsDir
  File "/oname=$PLUGINSDIR\preinstall.ps1" "${ASM_HOOK_DIR}\preinstall.ps1"
  nsExec::ExecToStack 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$PLUGINSDIR\preinstall.ps1" -InstallDir "$INSTDIR"'
  Pop $0
  Pop $1
  StrCmp $0 "0" preinstall_done
  StrCmp $0 "2" cli_running
    MessageBox MB_ICONSTOP "无法检查目标安装目录的使用状态。请查看安装详情。" /SD IDOK
    DetailPrint "$1"
    SetErrorLevel 2
    Quit
  cli_running:
    MessageBox MB_ICONSTOP "此安装目录的 ASM 后台或 MCP 连接仍在运行。请先退出 ASM 并断开使用此目录的 MCP 连接，再运行安装程序。" /SD IDOK
    SetErrorLevel 2
    Quit
  preinstall_done:
FunctionEnd

!macro NSIS_HOOK_PREINSTALL
  Call CheckAsmInstallDirectory
  SetOutPath "$INSTDIR"
!macroend
