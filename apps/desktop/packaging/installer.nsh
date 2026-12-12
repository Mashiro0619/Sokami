; Custom NSIS hooks for Sokami Windows per-user installer.
; 1. Grants Chromium sandbox AppContainer (`*S-1-15-2-2`) read+execute ACL on custom `$INSTDIR`
;    (guarding against bare drive roots such as `/S /D=D:\`).
; 2. Adds a default-UNCHECKED, bilingual uninstall page option to remove user data (`~/.sokami` or
;    validated `bootstrap.json` home) plus ONLY the matching `runtime\<sha256-16>` directory, using
;    a reparse-point-safe iterative deleter (`uninst-helper.ps1`) instead of NSIS v3.04 `RMDir /r`
;    so NTFS junctions and directory symlinks are never traversed.

!include "nsDialogs.nsh"
!include "LogicLib.nsh"
; Capture installer.nsh's own directory at include time (inside `!macro`, `${__FILEDIR__}` expands at the caller site).
!define SOKAMI_PACKAGING_DIR "${__FILEDIR__}"

!macro customInstall
  ; Grant ALL RESTRICTED APPLICATION PACKAGES (S-1-15-2-2) RX permission so Chromium's sandbox can start
  ; even when the user picks a non-default per-user folder outside %LOCALAPPDATA%\Programs.
  ; Strip any trailing backslash so CRT argument parsing never treats `\"` as an escaped quote;
  ; `/L` ensures `icacls` never traverses directory symlinks/junctions under `/T`.
  Push $0
  Push $1
  StrCpy $0 "$INSTDIR"
  ${Do}
    StrCpy $1 $0 "" -1
    ${If} $1 == "\"
      StrCpy $0 $0 -1
    ${Else}
      ${ExitDo}
    ${EndIf}
  ${Loop}
  StrLen $1 $0
  ${If} $1 > 2
    nsExec::ExecToLog '"$SYSDIR\icacls.exe" "$0" /grant "*S-1-15-2-2:(OI)(CI)(RX)" /T /C /L /Q'
    Pop $1
    ${If} $1 != 0
      DetailPrint "Warning: icacls returned exit code $1 for $0"
    ${EndIf}
  ${Else}
    DetailPrint "Warning: skipping icacls on bare drive root $0"
  ${EndIf}
  Pop $1
  Pop $0
!macroend

!ifdef BUILD_UNINSTALLER

Var SokamiDeleteDataDialog
Var SokamiDeleteDataCheckbox
Var SokamiDeleteDataChecked
Var SokamiResolvedHome
Var SokamiRuntimeHash
Var SokamiBootstrapStatus
Var SokamiStrHeaderTitle
Var SokamiStrHeaderSub
Var SokamiStrIntro
Var SokamiStrCheckbox
Var SokamiStrInvalidNote
Var SokamiStrPathsNote
Var SokamiStrConfirmInvalid
Var SokamiStrConfirmValid

!macro customUnInit
  StrCpy $SokamiDeleteDataChecked "0"
  StrCpy $SokamiResolvedHome ""
  StrCpy $SokamiRuntimeHash ""
  StrCpy $SokamiBootstrapStatus "invalid"
!macroend

!macro customUnWelcomePage
  !insertmacro MUI_UNPAGE_WELCOME
  UninstPage custom un.SokamiDataPageCreate un.SokamiDataPageLeave

Function un.SokamiInitStrings
  ; Select Simplified Chinese for LCID 2052 (zh-CN) and English for all other locales, avoiding
  ; NSIS warning 6010/7025 under electron-builder's `-WX` (warnings-as-errors) multi-language builds.
  ${If} $LANGUAGE == 2052
    StrCpy $SokamiStrHeaderTitle "用户数据"
    StrCpy $SokamiStrHeaderSub "选择卸载时是否同时删除本地会话与设置"
    StrCpy $SokamiStrIntro "默认情况下，卸载 Sokami 会保留您的会话记录、设置、加密密钥与外部插件，重装后可继续使用。"
    StrCpy $SokamiStrCheckbox "同时删除用户数据（会话、设置、已保存密钥与外部插件）"
    StrCpy $SokamiStrInvalidNote "检测到数据目录配置无效、指向受保护系统目录或包含重解析点，已跳过数据目录自动删除；如勾选此项仅清理 bootstrap.json（不会影响同机便携版/绿色版运行时密钥），数据目录请手动清理。"
    StrCpy $SokamiStrPathsNote "数据目录：$SokamiResolvedHome$\r$\n运行时目录：$LOCALAPPDATA\Sokami\runtime\$SokamiRuntimeHash"
    StrCpy $SokamiStrConfirmInvalid "确定要删除 Sokami 的 bootstrap.json 指针文件吗？$\r$\n$\r$\n将删除：$LOCALAPPDATA\Sokami\bootstrap.json$\r$\n（因数据目录无效、受保护或为重解析点，不会自动删除数据目录，也不会影响同机其他实例的运行时目录。）"
    StrCpy $SokamiStrConfirmValid "确定要永久删除该 Sokami 数据目录的全部用户数据吗？$\r$\n$\r$\n此操作不可撤销，本地会话、设置、已保存 API 密钥与外部插件都将被移除（不会影响同机便携版/绿色版运行时密钥，且遇 NTFS 联接点仅删链接本身）。$\r$\n$\r$\n数据目录：$SokamiResolvedHome$\r$\n运行时目录：$LOCALAPPDATA\Sokami\runtime\$SokamiRuntimeHash"
  ${Else}
    StrCpy $SokamiStrHeaderTitle "User Data"
    StrCpy $SokamiStrHeaderSub "Choose whether to remove local sessions and settings when uninstalling"
    StrCpy $SokamiStrIntro "By default, uninstalling Sokami keeps your sessions, settings, encrypted credentials, and external plugins so you can continue using them after reinstalling."
    StrCpy $SokamiStrCheckbox "Also remove user data (sessions, settings, saved credentials, and external plugins)"
    StrCpy $SokamiStrInvalidNote "Detected an invalid or protected data directory path (or reparse point). Automatic deletion of the data directory has been skipped; checking this box only clears bootstrap.json without touching sibling portable/archive runtimes."
    StrCpy $SokamiStrPathsNote "Data directory: $SokamiResolvedHome$\r$\nRuntime directory: $LOCALAPPDATA\Sokami\runtime\$SokamiRuntimeHash"
    StrCpy $SokamiStrConfirmInvalid "Permanently remove Sokami's bootstrap pointer file?$\r$\n$\r$\nWill remove: $LOCALAPPDATA\Sokami\bootstrap.json$\r$\n(The data directory is invalid or protected and will NOT be deleted automatically.)"
    StrCpy $SokamiStrConfirmValid "Permanently remove all user data for this Sokami home directory?$\r$\n$\r$\nThis cannot be undone. Local sessions, settings, saved API keys, and external plugins will be removed (sibling portable/archive runtime keys are preserved, and NTFS junctions are removed without deleting their targets).$\r$\n$\r$\nData directory: $SokamiResolvedHome$\r$\nRuntime directory: $LOCALAPPDATA\Sokami\runtime\$SokamiRuntimeHash"
  ${EndIf}
FunctionEnd

Function un.StripTrailingCrLf
  Exch $0
  Push $1
  ${Do}
    StrCpy $1 $0 "" -1
    ${If} $1 == "$\r"
    ${OrIf} $1 == "$\n"
      StrCpy $0 $0 -1
    ${Else}
      ${ExitDo}
    ${EndIf}
  ${Loop}
  Pop $1
  Exch $0
FunctionEnd

Function un.ResolveSafeDataHome
  StrCpy $SokamiResolvedHome ""
  StrCpy $SokamiRuntimeHash ""
  StrCpy $SokamiBootstrapStatus "invalid"

  ${If} $LOCALAPPDATA == ""
    Return
  ${EndIf}

  InitPluginsDir
  Delete "$PLUGINSDIR\sokami-home.txt"
  File "/oname=$PLUGINSDIR\sokami-uninst.ps1" "${SOKAMI_PACKAGING_DIR}\uninst-helper.ps1"

  ; Always validate BOTH custom `bootstrap.json` home AND default `$PROFILE\.sokami` (never skip reparse-point checks).
  System::Call 'Kernel32::SetEnvironmentVariable(t "SOKAMI_UNINST_DIR", t "$INSTDIR")'
  System::Call 'Kernel32::SetEnvironmentVariable(t "SOKAMI_OUT_FILE", t "$PLUGINSDIR\sokami-home.txt")'

  nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\sokami-uninst.ps1" -Action resolve'
  Pop $0
  Pop $1

  StrCpy $2 ""
  StrCpy $4 ""
  StrCpy $5 ""
  IfFileExists "$PLUGINSDIR\sokami-home.txt" 0 checked
    ClearErrors
    FileOpen $3 "$PLUGINSDIR\sokami-home.txt" r
    IfErrors checked
      FileReadUTF16LE $3 $2
      FileReadUTF16LE $3 $4
      FileReadUTF16LE $3 $5
      FileClose $3
    Delete "$PLUGINSDIR\sokami-home.txt"

  Push $2
  Call un.StripTrailingCrLf
  Pop $2
  Push $4
  Call un.StripTrailingCrLf
  Pop $4
  Push $5
  Call un.StripTrailingCrLf
  Pop $5

  checked:
  ${If} $0 == 0
  ${AndIf} $4 != ""
  ${AndIf} $5 != ""
    ${If} $2 == "custom"
    ${OrIf} $2 == "default"
      StrCpy $SokamiBootstrapStatus "$2"
      StrCpy $SokamiResolvedHome "$4"
      StrCpy $SokamiRuntimeHash "$5"
    ${EndIf}
  ${EndIf}
FunctionEnd

Function un.SokamiDataPageCreate
  StrCpy $SokamiDeleteDataChecked "0"
  ${If} ${isUpdated}
    Abort
  ${EndIf}
  IfSilent 0 +2
    Abort

  Call un.ResolveSafeDataHome
  Call un.SokamiInitStrings

  !insertmacro MUI_HEADER_TEXT "$SokamiStrHeaderTitle" "$SokamiStrHeaderSub"

  nsDialogs::Create 1018
  Pop $SokamiDeleteDataDialog
  ${If} $SokamiDeleteDataDialog == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0 0 100% 24u "$SokamiStrIntro"
  Pop $0

  ${NSD_CreateCheckbox} 0 30u 100% 20u "$SokamiStrCheckbox"
  Pop $SokamiDeleteDataCheckbox
  ${NSD_SetState} $SokamiDeleteDataCheckbox ${BST_UNCHECKED}

  ${If} $SokamiBootstrapStatus == "invalid"
    ${NSD_CreateLabel} 12u 54u 92% 40u "$SokamiStrInvalidNote"
    Pop $0
  ${Else}
    ${NSD_CreateLabel} 12u 54u 92% 40u "$SokamiStrPathsNote"
    Pop $0
  ${EndIf}

  nsDialogs::Show
FunctionEnd

Function un.SokamiDataPageLeave
  ${NSD_GetState} $SokamiDeleteDataCheckbox $0
  ${If} $0 == ${BST_CHECKED}
    ${If} $SokamiBootstrapStatus == "invalid"
      MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "$SokamiStrConfirmInvalid" IDYES confirmed IDNO cancelled
    ${Else}
      MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "$SokamiStrConfirmValid" IDYES confirmed IDNO cancelled
    ${EndIf}
    cancelled:
      ${NSD_SetState} $SokamiDeleteDataCheckbox ${BST_UNCHECKED}
      StrCpy $SokamiDeleteDataChecked "0"
      Abort
    confirmed:
      StrCpy $SokamiDeleteDataChecked "1"
  ${Else}
    StrCpy $SokamiDeleteDataChecked "0"
  ${EndIf}
FunctionEnd
!macroend

!macro customUnInstall
  ${IfNot} ${isUpdated}
    ${If} $SokamiDeleteDataChecked == "1"
    ${AndIf} $LOCALAPPDATA != ""
      InitPluginsDir
      File "/oname=$PLUGINSDIR\sokami-uninst.ps1" "${SOKAMI_PACKAGING_DIR}\uninst-helper.ps1"
      System::Call 'Kernel32::SetEnvironmentVariable(t "SOKAMI_UNINST_DIR", t "$INSTDIR")'
      ${If} $SokamiBootstrapStatus != "invalid"
      ${AndIf} $SokamiResolvedHome != ""
      ${AndIf} $SokamiResolvedHome != "$PROFILE"
      ${AndIf} $SokamiResolvedHome != "$LOCALAPPDATA"
      ${AndIf} $SokamiResolvedHome != "$APPDATA"
      ${AndIf} $SokamiResolvedHome != "$WINDIR"
      ${AndIf} $SokamiResolvedHome != "$INSTDIR"
        System::Call 'Kernel32::SetEnvironmentVariable(t "SOKAMI_DEL_HOME", t "$SokamiResolvedHome")'
        System::Call 'Kernel32::SetEnvironmentVariable(t "SOKAMI_DEL_HASH", t "$SokamiRuntimeHash")'
        System::Call 'Kernel32::SetEnvironmentVariable(t "SOKAMI_DEL_BOOTSTRAP_ONLY", t "0")'
      ${Else}
        System::Call 'Kernel32::SetEnvironmentVariable(t "SOKAMI_DEL_HOME", t "")'
        System::Call 'Kernel32::SetEnvironmentVariable(t "SOKAMI_DEL_HASH", t "")'
        ${If} $SokamiBootstrapStatus == "invalid"
          System::Call 'Kernel32::SetEnvironmentVariable(t "SOKAMI_DEL_BOOTSTRAP_ONLY", t "1")'
        ${Else}
          System::Call 'Kernel32::SetEnvironmentVariable(t "SOKAMI_DEL_BOOTSTRAP_ONLY", t "0")'
        ${EndIf}
      ${EndIf}
      nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\sokami-uninst.ps1" -Action delete'
      Pop $0
      Delete "$PLUGINSDIR\sokami-uninst.ps1"
    ${EndIf}
  ${EndIf}
!macroend

!endif
