$ErrorActionPreference = 'Continue'
$procs = Get-Process -Name 'SLDWORKS' -ErrorAction SilentlyContinue
if ($procs) {
    foreach ($p in $procs) {
        Write-Host ("PROC: Id=" + $p.Id + " Name=" + $p.ProcessName + " Title=" + $p.MainWindowTitle)
    }
} else {
    Write-Host "PROC: SLDWORKS not running (read-only probe will NOT launch a hidden instance)"
}

foreach ($progId in @('SldWorks.Application.34', 'SldWorks.Application')) {
    try {
        $o = [System.Runtime.InteropServices.Marshal]::GetActiveObject($progId)
        Write-Host ("GetActiveObject OK: " + $progId + " rev=" + $o.RevisionNumber() + " docs=" + $o.GetDocumentCount())
    } catch {
        Write-Host ("GetActiveObject ERR: " + $progId + " -> " + $_.Exception.Message)
    }
}

$t = [Type]::GetTypeFromProgID('SldWorks.Application')
Write-Host ("ProgID Registered: " + ($null -ne $t) + " (" + $t + ")")
