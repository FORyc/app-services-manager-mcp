; Captured at include time so macros can still find files next to this hook.
!define ASM_HOOK_DIR "${__FILEDIR__}"

; Stop the old Daemon / desktop shell and silently remove previous editions
; (including the early Spring Boot MCP name) before unpacking. User data in
; %USERPROFILE%\.app-services-manager-mcp must never be deleted.
;
; Do NOT SetOutPath $PLUGINSDIR here. Tauri's installer.nsi does
;   SetOutPath $INSTDIR
;   !insertmacro NSIS_HOOK_PREINSTALL
;   File /a "/oname=<rel>" <src>
; and File /oname=relative is resolved against $OUTDIR. Changing $OUTDIR to
; $PLUGINSDIR made v0.3.6 write _up_\_up_\dist\cli.d.ts into
; %TEMP%\nssXXXX.tmp and fail with "Error opening file for writing".
!macro NSIS_HOOK_PREINSTALL
  InitPluginsDir
  File "/oname=$PLUGINSDIR\preinstall.ps1" "${ASM_HOOK_DIR}\preinstall.ps1"
  nsExec::ExecToLog 'taskkill /F /IM "app-services-manager-mcp-desktop.exe" /T'
  nsExec::ExecToLog 'taskkill /F /IM "App Services Manager MCP.exe" /T'
  nsExec::ExecToLog 'taskkill /F /IM "spring-boot-mcp-desktop.exe" /T'
  nsExec::ExecToLog 'taskkill /F /IM "Spring Boot MCP.exe" /T'
  nsExec::ExecToLog 'powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "$PLUGINSDIR\preinstall.ps1"'
  SetOutPath "$INSTDIR"
!macroend
