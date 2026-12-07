# Reparse-point-safe data home resolver and directory remover invoked by Sokami's NSIS uninstaller.
# All inputs arrive via environment variables (never interpolated into source text) to eliminate quoting/injection issues.
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet("resolve", "delete")]
  [string]$Action
)

$ErrorActionPreference = "Stop"

function Normalize-WinPath([string]$raw) {
  if ([string]::IsNullOrWhiteSpace($raw)) { return $null }
  try {
    return [IO.Path]::GetFullPath($raw.Trim()).TrimEnd('\').ToLowerInvariant()
  } catch {
    return $null
  }
}

function Has-ReparsePointInChain([string]$fullPath) {
  $cur = $fullPath.TrimEnd('\')
  while ($cur -and $cur.Length -gt 3) {
    if ([IO.Directory]::Exists($cur) -or [IO.File]::Exists($cur)) {
      try {
        $attr = [IO.File]::GetAttributes($cur)
        if (($attr -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
          return $true
        }
      } catch {
        # Fail closed when attributes cannot be inspected.
        return $true
      }
    }
    $next = Split-Path -Parent $cur
    if ($next -eq $cur) { break }
    $cur = $next
  }
  return $false
}

function Get-RuntimeHash([string]$fullPath) {
  $norm = $fullPath.TrimEnd('\')
  if ($norm -match '^[A-Za-z]:$') { $norm = "$norm\" }
  $norm = $norm.ToLowerInvariant()
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($norm)
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $digest = $sha.ComputeHash($bytes)
    $hex = -join ($digest | ForEach-Object { $_.ToString("x2") })
    return $hex.Substring(0, 16)
  } finally {
    $sha.Dispose()
  }
}

function Get-KnownUserFolders() {
  $folders = New-Object 'System.Collections.Generic.List[string]'
  $specialNames = @(
    "Desktop", "DesktopDirectory", "MyDocuments", "Personal", "MyPictures",
    "MyMusic", "MyVideos", "Favorites", "StartMenu", "Startup", "Recent",
    "SendTo", "UserProfile", "ApplicationData", "LocalApplicationData",
    "CommonApplicationData", "CommonDocuments", "CommonDesktopDirectory",
    "ProgramFiles", "ProgramFilesX86", "CommonProgramFiles", "CommonProgramFilesX86",
    "System", "SystemX86", "Windows"
  )
  foreach ($name in $specialNames) {
    try {
      $sf = [Environment+SpecialFolder]::$name
      $p = [Environment]::GetFolderPath($sf)
      if ($p) { $folders.Add($p) }
    } catch {}
  }
  # Include redirected Downloads folder from registry User Shell Folders if present.
  try {
    $usf = Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders' -ErrorAction SilentlyContinue
    if ($usf) {
      foreach ($prop in @('{374DE290-123F-4565-9164-39C4925E467B}', '{7D83EE9B-2244-4E70-B1F5-5393042AF1E4}', 'Desktop', 'Personal', 'My Pictures', 'My Music', 'My Video')) {
        $v = $usf.$prop
        if ($v -is [string] -and $v.Length -gt 0) {
          $folders.Add([Environment]::ExpandEnvironmentVariables($v))
        }
      }
    }
  } catch {}
  # Include all OneDrive roots (personal / commercial).
  try {
    foreach ($item in (Get-ChildItem env:OneDrive* -ErrorAction SilentlyContinue)) {
      if ($item.Value) { $folders.Add($item.Value) }
    }
  } catch {}
  if ($env:USERPROFILE) {
    foreach ($sub in @("Desktop", "Documents", "Downloads", "Pictures", "Music", "Videos", "OneDrive")) {
      $folders.Add((Join-Path $env:USERPROFILE $sub))
    }
  }
  return $folders
}

function Test-SafeHomePath([string]$raw, [string]$uninstDir) {
  if (-not ($raw -is [string])) { return $null }
  if ($raw.Length -eq 0 -or $raw.Length -ge 900) { return $null }
  if ($raw -notmatch '^[A-Za-z]:[\\/]') { return $null }
  if ($raw -match '[\x00-\x1f*?<>|]') { return $null }
  if ($raw.StartsWith('\\')) { return $null }

  $full = $null
  try {
    $full = [IO.Path]::GetFullPath($raw).TrimEnd('\')
  } catch {
    return $null
  }
  if (-not $full -or $full.Length -ge 900 -or ($full -notmatch '^[A-Za-z]:\\.+')) {
    return $null
  }
  $low = $full.ToLowerInvariant()
  $driveRoot = Normalize-WinPath ([IO.Path]::GetPathRoot($full))

  $localPrograms = if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA "Programs" } else { $null }
  # Prefixes whose descendants must never be auto-deleted (includes 64-bit ProgramW6432 and %LOCALAPPDATA%\Programs\).
  $prefixBlocked = @(
    $env:WINDIR, $env:SystemRoot, $env:ProgramW6432, $env:ProgramFiles,
    ${env:ProgramFiles(x86)}, $env:CommonProgramW6432, $env:CommonProgramFiles,
    ${env:CommonProgramFiles(x86)}, $env:ProgramData, $localPrograms, $uninstDir
  ) | ForEach-Object { Normalize-WinPath $_ } | Where-Object { $_ }

  # Protected roots whose strict ancestors (e.g. C:\Users, %USERPROFILE%\AppData) must never be auto-deleted.
  $ancestorTargets = @(
    $env:USERPROFILE, $env:LOCALAPPDATA, $env:APPDATA, $env:WINDIR, $env:ProgramData, $uninstDir
  ) | ForEach-Object { Normalize-WinPath $_ } | Where-Object { $_ }

  $usersDir = if ($env:USERPROFILE) { Normalize-WinPath (Split-Path -Parent $env:USERPROFILE) } else { $null }
  $appDataRoot = if ($env:LOCALAPPDATA) { Normalize-WinPath (Split-Path -Parent $env:LOCALAPPDATA) } else { $null }
  $known = Get-KnownUserFolders | ForEach-Object { Normalize-WinPath $_ } | Where-Object { $_ }

  $exactBlocked = @(
    $driveRoot, $usersDir, $appDataRoot, $env:USERPROFILE, $env:LOCALAPPDATA,
    $env:APPDATA, $env:PUBLIC, $env:TEMP, $env:TMP, $localPrograms
  ) + $known + $prefixBlocked | ForEach-Object { Normalize-WinPath $_ } | Where-Object { $_ }

  if ($exactBlocked -contains $low) { return $null }
  foreach ($pb in $prefixBlocked) {
    if ($low.StartsWith($pb + '\')) { return $null }
  }
  foreach ($at in $ancestorTargets) {
    if ($at.StartsWith($low + '\')) { return $null }
  }
  if (Has-ReparsePointInChain $full) { return $null }
  return $full
}

function Remove-ReparseSafeTree([string]$root) {
  if ([string]::IsNullOrWhiteSpace($root)) { return }
  $full = $null
  try {
    $full = [IO.Path]::GetFullPath($root).TrimEnd('\')
  } catch {
    return
  }
  if (-not $full -or $full.Length -le 3 -or ($full -notmatch '^[A-Za-z]:\\.+')) { return }
  if (-not [IO.Directory]::Exists($full) -and -not [IO.File]::Exists($full)) { return }
  # Re-verify root and every existing ancestor have zero reparse points immediately before deletion.
  if (Has-ReparsePointInChain $full) { return }

  if ([IO.File]::Exists($full)) {
    try {
      $fa = [IO.File]::GetAttributes($full)
      if (($fa -band [IO.FileAttributes]::ReadOnly) -ne 0) {
        [IO.File]::SetAttributes($full, $fa -band (-bnot [IO.FileAttributes]::ReadOnly))
      }
      [IO.File]::Delete($full)
    } catch {}
    return
  }

  $stack = New-Object 'System.Collections.Generic.Stack[string]'
  $dirs = New-Object 'System.Collections.Generic.List[string]'
  $stack.Push($full)

  while ($stack.Count -gt 0) {
    $dir = $stack.Pop()
    try {
      $da = [IO.File]::GetAttributes($dir)
      if (($da -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        # NTFS junction or directory symlink: remove ONLY the link itself without recursing into its target.
        [IO.Directory]::Delete($dir, $false)
        continue
      }
    } catch {
      continue
    }
    $dirs.Add($dir)

    try {
      foreach ($file in [IO.Directory]::EnumerateFiles($dir)) {
        try {
          $fa = [IO.File]::GetAttributes($file)
          if (($fa -band [IO.FileAttributes]::ReadOnly) -ne 0 -and ($fa -band [IO.FileAttributes]::ReparsePoint) -eq 0) {
            [IO.File]::SetAttributes($file, $fa -band (-bnot [IO.FileAttributes]::ReadOnly))
          }
          [IO.File]::Delete($file)
        } catch {}
      }
    } catch {}

    try {
      foreach ($sub in [IO.Directory]::EnumerateDirectories($dir)) {
        try {
          $sa = [IO.File]::GetAttributes($sub)
          if (($sa -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
            # Never traverse NTFS junctions / directory symlinks (replaces NSIS v3.04 `RMDir /r`).
            [IO.Directory]::Delete($sub, $false)
          } else {
            $stack.Push($sub)
          }
        } catch {}
      }
    } catch {}
  }

  for ($i = $dirs.Count - 1; $i -ge 0; $i--) {
    try {
      $da = [IO.File]::GetAttributes($dirs[$i])
      if (($da -band [IO.FileAttributes]::ReadOnly) -ne 0) {
        [IO.File]::SetAttributes($dirs[$i], $da -band (-bnot [IO.FileAttributes]::ReadOnly))
      }
      [IO.Directory]::Delete($dirs[$i], $false)
    } catch {}
  }
}

function Remove-EmptyDirIfSafe([string]$dir) {
  if ([string]::IsNullOrWhiteSpace($dir)) { return }
  if (-not [IO.Directory]::Exists($dir)) { return }
  if (Has-ReparsePointInChain $dir) { return }
  try {
    [IO.Directory]::Delete($dir, $false)
  } catch {
    # Still contains sibling portable/zip runtime data or locked files — leave intact.
  }
}

if ($Action -eq "resolve") {
  $outFile = $env:SOKAMI_OUT_FILE
  $uninstDir = $env:SOKAMI_UNINST_DIR
  $localAppData = $env:LOCALAPPDATA
  $userProfile = $env:USERPROFILE
  $enc = New-Object System.Text.UnicodeEncoding($false, $false)

  $status = "invalid"
  $resolvedPath = ""
  $hash = ""

  try {
    if (-not [string]::IsNullOrWhiteSpace($localAppData)) {
      $bootPath = Join-Path $localAppData "Sokami\bootstrap.json"
      if ([IO.File]::Exists($bootPath) -and -not (Has-ReparsePointInChain $bootPath)) {
        $json = Get-Content -LiteralPath $bootPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $safe = Test-SafeHomePath $json.home $uninstDir
        if ($safe) {
          $status = "custom"
          $resolvedPath = $safe
          $hash = Get-RuntimeHash $safe
        }
      } elseif (-not [IO.File]::Exists($bootPath) -and -not [string]::IsNullOrWhiteSpace($userProfile)) {
        $defaultHome = Join-Path $userProfile ".sokami"
        $safe = Test-SafeHomePath $defaultHome $uninstDir
        if ($safe) {
          $status = "default"
          $resolvedPath = $safe
          $hash = Get-RuntimeHash $safe
        }
      }
    }
  } catch {
    $status = "invalid"
    $resolvedPath = ""
    $hash = ""
  }

  if ($outFile) {
    $payload = "$status`n$resolvedPath`n$hash"
    [IO.File]::WriteAllText($outFile, $payload, $enc)
  }
  exit 0
}

if ($Action -eq "delete") {
  $uninstDir = $env:SOKAMI_UNINST_DIR
  $localAppData = $env:LOCALAPPDATA
  $delHome = $env:SOKAMI_DEL_HOME
  $delHash = $env:SOKAMI_DEL_HASH

  $deletedHomeSafe = $null
  if (-not [string]::IsNullOrWhiteSpace($delHome)) {
    $safeHome = Test-SafeHomePath $delHome $uninstDir
    if ($safeHome) {
      Remove-ReparseSafeTree $safeHome
      if (-not [IO.Directory]::Exists($safeHome)) {
        $deletedHomeSafe = $safeHome
      }
    }
  }

  if ($deletedHomeSafe -and -not [string]::IsNullOrWhiteSpace($localAppData)) {
    $localRoot = Join-Path $localAppData "Sokami"
    if ([IO.Directory]::Exists($localRoot) -and -not (Has-ReparsePointInChain $localRoot)) {
      $computedHash = Get-RuntimeHash $deletedHomeSafe
      if (
        $computedHash -match '^[0-9a-f]{16}$' -and
        ([string]::IsNullOrWhiteSpace($delHash) -or $delHash -eq $computedHash)
      ) {
        $runtimeDir = Join-Path $localRoot ("runtime\" + $computedHash)
        Remove-ReparseSafeTree $runtimeDir
      }
      $bootPath = Join-Path $localRoot "bootstrap.json"
      if ([IO.File]::Exists($bootPath)) {
        try {
          $ba = [IO.File]::GetAttributes($bootPath)
          if (($ba -band [IO.FileAttributes]::ReparsePoint) -eq 0) {
            [IO.File]::Delete($bootPath)
          }
        } catch {}
      }
      Remove-EmptyDirIfSafe (Join-Path $localRoot "runtime")
      Remove-EmptyDirIfSafe $localRoot
    }
  }
  exit 0
}
