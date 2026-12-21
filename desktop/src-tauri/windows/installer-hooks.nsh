; Captured at include time so macros can still find files next to this hook.
!define ASM_HOOK_DIR "${__FILEDIR__}"

; Stop the old Daemon / desktop shell and silently remove previous editions
; (including the early Spring Boot MCP name) before unpacking. User data in
; %USERPROFILE%\.app-services-manager-mcp must never be deleted.
!macro NSIS_HOOK_PREINSTALL
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File "${ASM_HOOK_DIR}\preinstall.ps1"
  nsExec::ExecToLog 'taskkill /F /IM "app-services-manager-mcp-desktop.exe" /T'
  nsExec::ExecToLog 'taskkill /F /IM "App Services Manager MCP.exe" /T'
  nsExec::ExecToLog 'taskkill /F /IM "spring-boot-mcp-desktop.exe" /T'
  nsExec::ExecToLog 'taskkill /F /IM "Spring Boot MCP.exe" /T'
  nsExec::ExecToLog 'powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "$PLUGINSDIR\preinstall.ps1"'
!macroend
