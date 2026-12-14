# One read-only Windows desktop process-tree sample. Never serialize command lines.
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidateRange(1, 2147483647)]
    [int]$RootProcessId
)

$ErrorActionPreference = 'Stop'
$sampledAt = [DateTime]::UtcNow.ToString('o')
$byParent = @{}
$root = $null
$fields = 'ProcessId', 'ParentProcessId', 'CreationDate', 'HandleCount', 'PrivatePageCount', 'WorkingSetSize'
foreach ($process in (Get-CimInstance -ClassName Win32_Process -Property $fields)) {
    if ($process.ProcessId -eq $RootProcessId) { $root = $process }
    $byParent[$process.ParentProcessId] += @($process)
}
if (!$root) { throw "Desktop root PID $RootProcessId was not found." }

$queue = [System.Collections.Generic.Queue[object]]::new()
$queue.Enqueue($root)
$seen = @{}
$rows = while ($queue.Count) {
    $current = $queue.Dequeue()
    $id = $current.ProcessId
    if ($seen.ContainsKey($id)) { continue }
    $seen[$id] = $true
    foreach ($child in $byParent[$id]) {
        # Windows can reuse a dead parent's PID while its original child is still alive.
        if ($child.CreationDate -ge $current.CreationDate) { $queue.Enqueue($child) }
    }
    [pscustomobject]@{
        pid = $id
        parentPid = $current.ParentProcessId
        startedAt = $current.CreationDate.ToUniversalTime().ToString('o')
        role = if ($id -eq $RootProcessId) { 'main' } else { 'child' }
        handles = $current.HandleCount
        privateBytes = $current.PrivatePageCount
        workingSetBytes = $current.WorkingSetSize
    }
}

# Only request command lines for the measured descendants. Keep counters from the first snapshot.
$children = @($rows | Where-Object { $_.pid -ne $RootProcessId })
for ($start = 0; $start -lt $children.Count; $start += 32) {
    $last = [Math]::Min($start + 31, $children.Count - 1)
    $batch = @{}
    foreach ($row in $children[$start..$last]) { $batch[$row.pid] = $row }
    $filter = ($batch.Keys | ForEach-Object { "ProcessId=$_" }) -join ' OR '
    foreach ($process in (Get-CimInstance -ClassName Win32_Process -Filter $filter -Property ProcessId,CreationDate,CommandLine)) {
        $row = $batch[$process.ProcessId]
        if ($row.startedAt -ne $process.CreationDate.ToUniversalTime().ToString('o')) { continue }
        if ($process.CommandLine -match '(?:^|\s)--type=(gpu-process|renderer|utility)(?:\s|$)') {
            $row.role = $Matches[1]
        }
    }
}

[pscustomobject]@{
    sampledAt = $sampledAt
    rootPid = $RootProcessId
    processes = @($rows)
} | ConvertTo-Json -Depth 3 -Compress
