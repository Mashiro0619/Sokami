; Custom NSIS hooks for Sokami Windows per-user installer.
; 1. Grants Chromium sandbox AppContainer (`*S-1-15-2-2`) read+execute ACL on custom `$INSTDIR`.
; 2. Adds a default-UNCHECKED uninstall page option to remove user data (`~/.sokami` or validated `bootstrap.json` home),
;    skipped automatically on silent uninstalls and in-place upgrades (`${isUpdated}`).

!include "nsDialogs.nsh"
!include "LogicLib.nsh"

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
  nsExec::ExecToLog '"$SYSDIR\icacls.exe" "$0" /grant "*S-1-15-2-2:(OI)(CI)(RX)" /T /C /L /Q'
  Pop $1
  ${If} $1 != 0
    DetailPrint "Warning: icacls returned exit code $1 for $0"
  ${EndIf}
  Pop $1
  Pop $0
!macroend

!ifdef BUILD_UNINSTALLER

Var SokamiDeleteDataDialog
Var SokamiDeleteDataCheckbox
Var SokamiDeleteDataChecked
Var SokamiResolvedHome
Var SokamiBootstrapStatus

!macro customUnInit
  StrCpy $SokamiDeleteDataChecked "0"
  StrCpy $SokamiResolvedHome "$PROFILE\.sokami"
  StrCpy $SokamiBootstrapStatus "default"
!macroend

!macro customUnWelcomePage
  !insertmacro MUI_UNPAGE_WELCOME
  UninstPage custom un.SokamiDataPageCreate un.SokamiDataPageLeave

Function un.ResolveSafeDataHome
  StrCpy $SokamiResolvedHome "$PROFILE\.sokami"
  StrCpy $SokamiBootstrapStatus "default"

  IfFileExists "$LOCALAPPDATA\Sokami\bootstrap.json" 0 done
    InitPluginsDir
    Delete "$PLUGINSDIR\sokami-home.txt"
    ; Pass paths via environment variables (never interpolated into PowerShell source) to avoid escaping/injection bugs.
    System::Call 'Kernel32::SetEnvironmentVariable(t "SOKAMI_UNINST_DIR", t "$INSTDIR")'
    System::Call 'Kernel32::SetEnvironmentVariable(t "SOKAMI_OUT_FILE", t "$PLUGINSDIR\sokami-home.txt")'

    ; Strictly parse & validate `home` in bootstrap.json using Windows PowerShell and write result as UTF-16LE (no BOM):
    ; - Reject non-strings, control chars, wildcards, device paths (\\?\, \\.\), length >= 900
    ; - Require explicit drive-letter rooted path (`^[A-Za-z]:[\\/]`) before and `^[A-Za-z]:\\.+` after GetFullPath
    ;   (rejects UNC //server/share & \\server\share, drive-relative C:rel, \foo, /foo, and bare drive roots)
    ; - Reject reparse points (NTFS junctions / symlinks) on target or any existing ancestor inside the drive
    ; - Include 64-bit ProgramW6432 (critical because NSIS invokes 32-bit SysWOW64 PowerShell), system roots,
    ;   user profile, AppData, known user libraries, and $INSTDIR
    ; - Reject descendants of system roots AND strict ancestors of protected roots (e.g. C:\Users, %USERPROFILE%\AppData)
    nsExec::ExecToStack `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "function Norm([string]$$x){ if(-not $$x){ return $$null }; try { return [IO.Path]::GetFullPath($$x).TrimEnd('\').ToLowerInvariant() } catch { return $$null } }; $$out = $$env:SOKAMI_OUT_FILE; $$enc = New-Object System.Text.UnicodeEncoding($$false,$$false); $$res = 'INVALID'; try { $$p = Join-Path $$env:LOCALAPPDATA 'Sokami\bootstrap.json'; $$j = Get-Content -LiteralPath $$p -Raw -Encoding UTF8 | ConvertFrom-Json; $$h = $$j.home; if(($$h -is [string]) -and $$h.Length -gt 0 -and $$h.Length -lt 900 -and ($$h -match '^[A-Za-z]:[\\/]') -and ($$h -notmatch '[\x00-\x1f*?<>|]') -and -not $$h.StartsWith('\\')){ $$full = [IO.Path]::GetFullPath($$h).TrimEnd('\'); if($$full.Length -lt 900 -and ($$full -match '^[A-Za-z]:\\.+')){ $$low = $$full.ToLowerInvariant(); $$root = Norm([IO.Path]::GetPathRoot($$full)); $$sysRoots = @($$env:WINDIR,$$env:SystemRoot,$$env:ProgramW6432,$$env:ProgramFiles,$${env:ProgramFiles(x86)},$$env:CommonProgramW6432,$$env:CommonProgramFiles,$${env:CommonProgramFiles(x86)},$$env:ProgramData,$$env:SOKAMI_UNINST_DIR) | ForEach-Object { Norm $$_ } | Where-Object { $$_ }; $$ancTargets = @($$env:USERPROFILE,$$env:LOCALAPPDATA,$$env:APPDATA,$$env:WINDIR,$$env:ProgramData,$$env:SOKAMI_UNINST_DIR) | ForEach-Object { Norm $$_ } | Where-Object { $$_ }; $$usersDir = if($$env:USERPROFILE){ Norm(Split-Path -Parent $$env:USERPROFILE) } else { $$null }; $$appDataRoot = if($$env:LOCALAPPDATA){ Norm(Split-Path -Parent $$env:LOCALAPPDATA) } else { $$null }; $$known = @('Desktop','Documents','Downloads','Pictures','Music','Videos','OneDrive') | ForEach-Object { if($$env:USERPROFILE){ Norm(Join-Path $$env:USERPROFILE $$_) } }; $$exactBad = @($$root,$$usersDir,$$appDataRoot,$$env:USERPROFILE,$$env:LOCALAPPDATA,$$env:APPDATA,$$env:PUBLIC,$$env:TEMP,$$env:TMP,(if($$env:LOCALAPPDATA){ Join-Path $$env:LOCALAPPDATA 'Programs' })) + $$known + $$sysRoots | ForEach-Object { Norm $$_ } | Where-Object { $$_ }; $$bad = ($$exactBad -contains $$low); if(-not $$bad){ foreach($$sr in $$sysRoots){ if($$low.StartsWith($$sr + '\')){ $$bad = $$true; break } } }; if(-not $$bad){ foreach($$at in $$ancTargets){ if($$at.StartsWith($$low + '\')){ $$bad = $$true; break } } }; if(-not $$bad){ $$cur = $$full; while($$cur -and $$cur.Length -gt 3){ if(Test-Path -LiteralPath $$cur){ $$item = Get-Item -LiteralPath $$cur -Force; if(($$item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0){ $$bad = $$true; break } }; $$next = Split-Path -Parent $$cur; if($$next -eq $$cur){ break }; $$cur = $$next } }; if(-not $$bad){ $$res = $$full } } } } catch { $$res = 'INVALID' }; if($$out){ [IO.File]::WriteAllText($$out, $$res, $$enc) }"`
    Pop $0
    Pop $1

    StrCpy $1 ""
    IfFileExists "$PLUGINSDIR\sokami-home.txt" 0 checked
      FileOpen $3 "$PLUGINSDIR\sokami-home.txt" r
      IfErrors checked
        FileReadUTF16LE $3 $1
        FileClose $3
      Delete "$PLUGINSDIR\sokami-home.txt"

    ; Strip any trailing CR/LF characters (LogicLib forbids ${OrIf} directly after ${While}).
    ${Do}
      StrCpy $2 $1 "" -1
      ${If} $2 == "$\r"
      ${OrIf} $2 == "$\n"
        StrCpy $1 $1 -1
      ${Else}
        ${ExitDo}
      ${EndIf}
    ${Loop}

    checked:
    ${If} $0 == 0
    ${AndIf} $1 != ""
    ${AndIf} $1 != "INVALID"
      StrCpy $SokamiResolvedHome "$1"
      StrCpy $SokamiBootstrapStatus "custom"
    ${Else}
      StrCpy $SokamiResolvedHome ""
      StrCpy $SokamiBootstrapStatus "invalid"
    ${EndIf}
  done:
FunctionEnd

Function un.SokamiDataPageCreate
  StrCpy $SokamiDeleteDataChecked "0"
  ${If} ${isUpdated}
    Abort
  ${EndIf}
  IfSilent 0 +2
    Abort

  Call un.ResolveSafeDataHome

  !insertmacro MUI_HEADER_TEXT "用户数据" "选择卸载时是否同时删除本地会话与设置"

  nsDialogs::Create 1018
  Pop $SokamiDeleteDataDialog
  ${If} $SokamiDeleteDataDialog == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0 0 100% 24u "默认情况下，卸载 Sokami 会保留您的会话记录、设置、加密密钥与外部插件，重装后可继续使用。"
  Pop $0

  ${NSD_CreateCheckbox} 0 30u 100% 20u "同时删除用户数据（会话、设置、已保存密钥与外部插件）"
  Pop $SokamiDeleteDataCheckbox
  ${NSD_SetState} $SokamiDeleteDataCheckbox ${BST_UNCHECKED}

  ${If} $SokamiBootstrapStatus == "invalid"
    ${NSD_CreateLabel} 12u 54u 92% 36u "检测到 bootstrap.json 配置无效或指向受保护系统目录，已跳过自定义路径自动删除；如勾选此项仅清理 $LOCALAPPDATA\Sokami，自定义目录请手动清理。"
    Pop $0
  ${Else}
    ${NSD_CreateLabel} 12u 54u 92% 36u "数据目录：$SokamiResolvedHome$\r$\n运行时目录：$LOCALAPPDATA\Sokami"
    Pop $0
  ${EndIf}

  nsDialogs::Show
FunctionEnd

Function un.SokamiDataPageLeave
  ${NSD_GetState} $SokamiDeleteDataCheckbox $0
  ${If} $0 == ${BST_CHECKED}
    ${If} $SokamiBootstrapStatus == "invalid"
      MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "确定要永久删除 Sokami 的运行时缓存目录吗？$\r$\n$\r$\n将删除：$LOCALAPPDATA\Sokami$\r$\n（因 bootstrap.json 无效或指向受保护路径，自定义数据目录不会被自动删除。）" IDYES confirmed IDNO cancelled
    ${Else}
      MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "确定要永久删除 Sokami 的所有用户数据吗？$\r$\n$\r$\n此操作不可撤销，所有本地会话、设置、已保存 API 密钥与外部插件都将被移除。$\r$\n$\r$\n数据目录：$SokamiResolvedHome$\r$\n运行时目录：$LOCALAPPDATA\Sokami" IDYES confirmed IDNO cancelled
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
      ${If} $SokamiResolvedHome != ""
      ${AndIf} $SokamiResolvedHome != "$PROFILE"
      ${AndIf} $SokamiResolvedHome != "$LOCALAPPDATA"
      ${AndIf} $SokamiResolvedHome != "$APPDATA"
      ${AndIf} $SokamiResolvedHome != "$WINDIR"
      ${AndIf} $SokamiResolvedHome != "$INSTDIR"
        RMDir /r "$SokamiResolvedHome"
      ${EndIf}
      RMDir /r "$LOCALAPPDATA\Sokami"
    ${EndIf}
  ${EndIf}
!macroend

!endif
