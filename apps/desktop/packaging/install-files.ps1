# Called from the NSIS hooks with the exact directories the builder will pass to its uninstaller.
# Never enumerate through junctions or use a recursive delete. A changed or foreign file belongs to the user.
param(
  [Parameter(Mandatory=$true)][ValidateSet('preflight','empty','record','replace','remove')][string]$Action,
  [Parameter(Mandatory=$true)][string]$Root,
  [string]$Inventory = [IO.Path]::Combine($PSScriptRoot, 'sokami-payload.json'),
  [string]$BackupNotice
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$receiptName = '.sokami-installed.json'
$uninstallerName = 'Uninstall Sokami.exe'
$payloadName = 'resources/sokami-install-files.json'

function Get-PlainDirectory([string]$candidate) {
  if ($candidate -notmatch '^[a-zA-Z]:[\\/]') { throw 'Expected an absolute local installation directory.' }
  $path = [IO.Path]::GetFullPath($candidate).TrimEnd('\')
  if ($path.Length -le 3) { throw 'The drive root is not an installation directory.' }
  for ($dir = $path; $dir -and $dir.Length -gt 3; $dir = [IO.Path]::GetDirectoryName($dir)) {
    try {
      $attrs = [IO.File]::GetAttributes($dir)
      if (($attrs -band [IO.FileAttributes]::ReparsePoint) -or -not ($attrs -band [IO.FileAttributes]::Directory)) {
        throw "Not a plain directory: $dir"
      }
    } catch [IO.DirectoryNotFoundException], [IO.FileNotFoundException] {
      # The installer may need to create this component. Check all existing parents too.
    }
  }
  return $path
}

function Assert-Empty([string]$path) {
  if ([IO.Directory]::Exists($path)) {
    foreach ($item in [IO.Directory]::EnumerateFileSystemEntries($path)) {
      throw "Installation directory not empty: $path"
    }
  }
}

function Assert-OutsideData([string]$path) {
  # An empty install target can still be inside a user's data or runtime tree.
  for ($dir = $path; $dir -and $dir.Length -gt 3; $dir = [IO.Path]::GetDirectoryName($dir)) {
    if ([IO.File]::Exists([IO.Path]::Combine($dir,'.sokami-owner.json')) -or
        [IO.File]::Exists([IO.Path]::Combine($dir,'data','sokami.db'))) {
      throw "Installation would overlap a Sokami data directory: $dir"
    }
  }
}

function Get-Digest([string]$path) {
  $stream = [IO.File]::OpenRead($path)
  $sha = [Security.Cryptography.SHA256]::Create()
  try { return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') }
  finally { $sha.Dispose(); $stream.Dispose() }
}

function Read-Receipt([string]$path, [string]$digest) {
  $file = [IO.Path]::Combine($path, $receiptName)
  if (($digest -notmatch '^[A-F0-9]{64}$') -or
      ([IO.File]::GetAttributes($file) -band [IO.FileAttributes]::ReparsePoint) -or
      (Get-Digest $file) -ne $digest) { throw "Installation receipt not verified: $path" }
  $data = [IO.File]::ReadAllText($file) | ConvertFrom-Json
  if ($data.schema -ne 1 -or $data.root -ne $path) { throw "Installation receipt belongs to a different directory: $path" }
  return $data
}

function Read-InventoriedTree([string]$path, $inventory, [bool]$recording, [bool]$keepUnknown) {
  $files = @{}
  $directories = @{}
  if ($recording) {
    foreach ($file in $inventory.files) { $files[$file] = $null }
  } else {
    foreach ($file in $inventory.files) { $files[$file.path] = $file.hash }
  }
  foreach ($dir in $inventory.directories) { $directories[$dir] = $true }
  $ownedFiles = New-Object 'System.Collections.Generic.List[object]'
  $ownedDirs = New-Object 'System.Collections.Generic.List[string]'
  $pending = New-Object 'System.Collections.Generic.Stack[string]'
  $pending.Push($path)
  while ($pending.Count) {
    $current = $pending.Pop()
    foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($current)) {
      $name = $entry.Substring($path.Length + 1).Replace('\','/')
      $attributes = [IO.File]::GetAttributes($entry)
      if (-not ($attributes -band [IO.FileAttributes]::ReparsePoint)) {
        if ($attributes -band [IO.FileAttributes]::Directory) {
          if ($directories.ContainsKey($name)) {
            $pending.Push($entry)
            $ownedDirs.Add($name)
            continue
          }
        } elseif (-not $recording -and $name -eq $receiptName) {
          continue
        } elseif ($files.ContainsKey($name)) {
          $digest = Get-Digest $entry
          if ($recording -or $digest -eq $files[$name]) {
            $ownedFiles.Add(@{ path = $name; hash = $digest })
            continue
          }
        }
      }
      if (-not $keepUnknown) { throw "Unrecognized, linked or changed installation entry: $entry" }
    }
  }
  if (-not $keepUnknown) {
    foreach ($essential in @('Sokami.exe', $uninstallerName, 'resources/app.asar')) {
      if (-not [IO.File]::Exists([IO.Path]::Combine($path,$essential))) {
        throw "Incomplete installation: $path"
      }
    }
  }
  return @{ files=$ownedFiles; directories=$ownedDirs }
}

function Backup-LegacyInstallation([string]$path, $tree) {
  # The old uninstaller may remove the entire tree. Matching names cannot prove
  # ownership of the bytes, so keep one independent copy before handing off.
  if (-not $BackupNotice) { throw 'Missing legacy backup notice path.' }
  $name = 'Sokami-legacy-' + [Guid]::NewGuid().ToString('N').Substring(0,12)
  $backup = [IO.Path]::Combine([IO.Path]::GetDirectoryName($path), $name)
  if ([IO.Directory]::Exists($backup)) { throw "Backup already exists: $backup" }
  try {
    $null = [IO.Directory]::CreateDirectory($backup)
    foreach ($name in $tree.directories) {
      $null = [IO.Directory]::CreateDirectory([IO.Path]::Combine($backup, $name))
    }
    foreach ($entry in $tree.files) {
      $src = [IO.Path]::Combine($path, $entry.path)
      $dst = [IO.Path]::Combine($backup, $entry.path)
      $null = Get-PlainDirectory ([IO.Path]::GetDirectoryName($src))
      if ([IO.File]::GetAttributes($src) -band [IO.FileAttributes]::ReparsePoint) { throw "Link: $src" }
      [IO.File]::Copy($src, $dst, $false)
      if ((Get-Digest $dst) -ne $entry.hash) { throw "Backup verification failed: $dst" }
    }
    # Do not invoke an old recursive uninstaller if anything changed while copying.
    if ([IO.File]::Exists([IO.Path]::Combine($path, $receiptName))) { throw 'Installation changed.' }
    $null = Read-InventoriedTree $path $tree $false $false
    [IO.File]::WriteAllText($BackupNotice, $backup, [Text.UnicodeEncoding]::new($false, $false))
  } catch {
    throw "Cannot complete the legacy backup at $backup. $($_.Exception.Message)"
  }
}

function Assert-PreviousInstallation([string]$path) {
  $command = $env:SOKAMI_INSTALL_UNINSTALL
  $registered = $env:SOKAMI_INSTALL_PREVIOUS
  if (-not $command) { Assert-Empty $path; return }
  # The stock NSIS helper uses the quoted executable and passes InstallLocation as the actual removal target.
  if ($command -notmatch '^"([^"]+)"(?:\s+/(?:currentuser|allusers))?\s*$') { throw 'Unexpected uninstall command.' }
  $executable = $Matches[1]
  if (-not $registered) { $registered = [IO.Path]::GetDirectoryName($executable) }
  $old = Get-PlainDirectory $registered
  if ([IO.Path]::Combine($old, $uninstallerName) -ne $executable) { throw "Mismatched installation records: $old" }
  if ($old -ne $path) {
    Assert-OutsideData $old
    if ($old.StartsWith("$path\",[StringComparison]::OrdinalIgnoreCase) -or
        $path.StartsWith("$old\",[StringComparison]::OrdinalIgnoreCase)) { throw 'Installation directories overlap.' }
    Assert-Empty $path
  }
  if (-not [IO.Directory]::Exists($old)) { return }
  if ($env:SOKAMI_INSTALL_DIGEST -or [IO.File]::Exists([IO.Path]::Combine($old,$receiptName))) {
    $receipt = Read-Receipt $old $env:SOKAMI_INSTALL_DIGEST
    $null = Read-InventoriedTree $old $receipt $false $false
  } else {
    # The previous uninstaller may remove its whole directory, before the new installer writes any files.
    # Accept only the registered, recognizable legacy payload. Never infer an old install from a directory name.
    if ([IO.File]::Exists([IO.Path]::Combine($old,$payloadName))) { throw 'Missing installation receipt.' }
    $payload = [IO.File]::ReadAllText($Inventory) | ConvertFrom-Json
    $tree = Read-InventoriedTree $old $payload $true $false
    Backup-LegacyInstallation $old $tree
  }
}

try {
  $rootDir = Get-PlainDirectory $Root
  if ($Action -in @('preflight','empty','record')) { Assert-OutsideData $rootDir }
  $receiptPath = [IO.Path]::Combine($rootDir,$receiptName)
  if ($Action -eq 'empty') { Assert-Empty $rootDir; exit 0 }
  if ($Action -eq 'preflight') { Assert-PreviousInstallation $rootDir; exit 0 }
  if ($Action -eq 'record') {
    $payload = [IO.File]::ReadAllText($Inventory) | ConvertFrom-Json
    $tree = Read-InventoriedTree $rootDir $payload $true $false
    if (-not [IO.File]::Exists([IO.Path]::Combine($rootDir,$payloadName))) { throw 'Missing installer inventory.' }
    $receipt = @{ schema=1;root=$rootDir;files=$tree.files;directories=$tree.directories }
    $bytes = [Text.Encoding]::UTF8.GetBytes(($receipt | ConvertTo-Json -Compress -Depth 5))
    $out = [IO.File]::Open($receiptPath,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
    try { $out.Write($bytes,0,$bytes.Length); $out.Flush($true) } finally { $out.Dispose() }
    [Console]::Out.Write((Get-Digest $receiptPath))
    exit 0
  }

  $receipt = Read-Receipt $rootDir $env:SOKAMI_INSTALL_DIGEST
  $tree = Read-InventoriedTree $rootDir $receipt $false ($Action -eq 'remove')
  # Keep the receipt and uninstaller until the other files have gone so a locked install can be retried.
  foreach ($entry in ($tree.files | Sort-Object { $_.path -eq $uninstallerName })) {
    $file = [IO.Path]::Combine($rootDir,$entry.path)
    $null = Get-PlainDirectory ([IO.Path]::GetDirectoryName($file))
    if (([IO.File]::GetAttributes($file) -band [IO.FileAttributes]::ReparsePoint) -or (Get-Digest $file) -ne $entry.hash) {
      throw "File changed during removal: $file"
    }
    [IO.File]::Delete($file)
  }
  for ($i=$tree.directories.Count-1; $i -ge 0; $i--) {
    $dir = Get-PlainDirectory ([IO.Path]::Combine($rootDir,$tree.directories[$i]))
    if (-not [IO.Directory]::GetFileSystemEntries($dir).Length) { [IO.Directory]::Delete($dir,$false) }
  }
  [IO.File]::Delete($receiptPath)
  if ([IO.Directory]::GetFileSystemEntries($rootDir).Length) { exit 10 }
  [IO.Directory]::Delete($rootDir,$false)
  exit 0
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
