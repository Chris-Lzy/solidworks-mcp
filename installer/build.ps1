param(
    [string]$Version = '1.1.0',
    [switch]$SkipPyInstaller
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$InstallerDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Split-Path -Parent $InstallerDir
$BuildDir = Join-Path $InstallerDir 'build'
$DistDir = Join-Path $RepoRoot 'dist'
$DocsDir = Join-Path $RepoRoot 'docs'
$PayloadZip = Join-Path $BuildDir 'payload.zip'
$OutExe = Join-Path $DistDir ("SolidWorks_MCP_Setup_v{0}.exe" -f $Version)
$IconPath = Join-Path $InstallerDir 'assets\app.ico'
$ManifestPath = Join-Path $InstallerDir 'app.manifest'
$ProgramCs = Join-Path $InstallerDir 'Program.cs'

$CscExe = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $CscExe)) {
    throw "Cannot find .NET 4.x C# compiler: $CscExe"
}

$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd -or -not (Test-Path -LiteralPath $NodeCmd.Source)) {
    throw "Cannot find host node.exe to bundle into portable runtime"
}
$HostNodeExe = $NodeCmd.Source

foreach ($d in @($BuildDir, $DistDir, $DocsDir)) {
    if (-not (Test-Path -LiteralPath $d)) {
        New-Item -ItemType Directory -Path $d -Force | Out-Null
    }
}

# Step 1: Build standalone Python + pywin32 COM worker (sw-com-worker.exe)
$PyiDistDir = Join-Path $BuildDir 'pyi-dist'
$PyiWorkDir = Join-Path $BuildDir 'pyi-work'
$WorkerOutDir = Join-Path $PyiDistDir 'sw-com-worker'
$WorkerExe = Join-Path $WorkerOutDir 'sw-com-worker.exe'

if (-not $SkipPyInstaller -or -not (Test-Path -LiteralPath $WorkerExe)) {
    Write-Host "[1/3] Building standalone sw-com-worker.exe (Python + pywin32)..." -ForegroundColor Cyan
    $VenvDir = Join-Path $BuildDir '.py-venv'
    $VenvPy = Join-Path $VenvDir 'Scripts\python.exe'
    if (-not (Test-Path -LiteralPath $VenvPy)) {
        python -m venv $VenvDir
        if ($LASTEXITCODE -ne 0) { throw "Failed to create PyInstaller build venv" }
    }
    & $VenvPy -c "import pywin32_system32, PyInstaller" 2>$null
    if ($LASTEXITCODE -ne 0) {
        & $VenvPy -m pip install --upgrade pip pywin32 pyinstaller --quiet
        if ($LASTEXITCODE -ne 0) { throw "Failed to install pywin32/pyinstaller in build venv" }
    }
    if (Test-Path -LiteralPath $PyiDistDir) { Remove-Item -LiteralPath $PyiDistDir -Recurse -Force }
    if (Test-Path -LiteralPath $PyiWorkDir) { Remove-Item -LiteralPath $PyiWorkDir -Recurse -Force }
    & $VenvPy -m PyInstaller `
        --noconfirm `
        --clean `
        --onedir `
        --console `
        --name sw-com-worker `
        --distpath $PyiDistDir `
        --workpath $PyiWorkDir `
        --specpath $PyiWorkDir `
        --hidden-import pythoncom `
        --hidden-import pywintypes `
        --hidden-import win32com `
        --hidden-import win32com.client `
        --hidden-import win32com.client.dynamic `
        --hidden-import win32api `
        --collect-binaries pywin32_system32 `
        (Join-Path $RepoRoot 'solidworks-mcp\sw-com-worker.py')
    if ($LASTEXITCODE -ne 0) { throw "PyInstaller build failed with exit code $LASTEXITCODE" }
}
if (-not (Test-Path -LiteralPath $WorkerExe)) {
    throw "Missing standalone worker executable: $WorkerExe"
}

$payloadRelFiles = @(
    'package.json',
    'config.json',
    'server.mjs',
    'sw-cli.mjs',
    'start.bat',
    'test.bat',
    'tunnel.bat',
    'README.md',
    'RULES.md',
    'GEMINI_SOLIDWORKS_SKILL.md',
    'src\upstream-mcp.mjs',
    'src\mcp-oauth-proxy.mjs',
    'scripts\gemini-tunnel.ps1',
    'public\index.html',
    'public\styles.css',
    'public\app.js',
    'solidworks-mcp\server.mjs',
    'solidworks-mcp\tool-definitions.mjs',
    'solidworks-mcp\sw-com-worker.py',
    'solidworks-mcp\sw-com-worker.ps1',
    'solidworks-mcp\self-check.mjs',
    'solidworks-mcp\test-full-suite.mjs',
    'solidworks-mcp\test-mcp.mjs',
    'solidworks-mcp\diag-com.ps1',
    'solidworks-mcp\diag-run.mjs'
)

$workerFiles = Get-ChildItem -LiteralPath $WorkerOutDir -Recurse -File
$totalEntries = $payloadRelFiles.Count + 1 + $workerFiles.Count
Write-Host "[2/3] Packaging payload.zip ($totalEntries entries: app + portable node.exe + standalone sw-com-worker)..." -ForegroundColor Cyan
if (Test-Path -LiteralPath $PayloadZip) { Remove-Item -LiteralPath $PayloadZip -Force }

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$fsOut = New-Object System.IO.FileStream($PayloadZip, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write)
$zip = New-Object System.IO.Compression.ZipArchive($fsOut, [System.IO.Compression.ZipArchiveMode]::Create, $false, [System.Text.Encoding]::UTF8)
try {
    foreach ($rel in $payloadRelFiles) {
        $full = Join-Path $RepoRoot $rel
        if (-not (Test-Path -LiteralPath $full)) {
            throw "Missing payload file: $full"
        }
        $entryName = $rel -replace '\\', '/'
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
            $zip, $full, $entryName, [System.IO.Compression.CompressionLevel]::Optimal
        ) | Out-Null
    }

    # Bundle portable node.exe so target PCs do NOT need Node.js installed
    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
        $zip, $HostNodeExe, 'runtime/node/node.exe', [System.IO.Compression.CompressionLevel]::Optimal
    ) | Out-Null

    # Bundle standalone sw-com-worker.exe + pywin32 runtime so target PCs do NOT need Python installed
    foreach ($wf in $workerFiles) {
        $relW = $wf.FullName.Substring($WorkerOutDir.Length + 1) -replace '\\', '/'
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
            $zip, $wf.FullName, ('runtime/sw-worker/' + $relW), [System.IO.Compression.CompressionLevel]::Optimal
        ) | Out-Null
    }
} finally {
    $zip.Dispose()
    $fsOut.Dispose()
}
$zipLen = (Get-Item -LiteralPath $PayloadZip).Length
Write-Host ("      payload.zip created: {0:N0} bytes ({1:N1} MB)" -f $zipLen, ($zipLen / 1MB)) -ForegroundColor Green

Write-Host "[3/3] Compiling $OutExe (csc.exe /warnaserror+)..." -ForegroundColor Cyan
$cscArgs = @(
    '/nologo',
    '/target:winexe',
    '/platform:anycpu',
    '/optimize+',
    '/warnaserror+',
    '/codepage:65001',
    '/utf8output',
    ("/out:{0}" -f $OutExe),
    ("/win32manifest:{0}" -f $ManifestPath),
    ("/resource:{0},SolidWorksMcp.payload.zip" -f $PayloadZip),
    '/reference:System.dll',
    '/reference:System.Core.dll',
    '/reference:System.Drawing.dll',
    '/reference:System.Windows.Forms.dll',
    '/reference:System.IO.Compression.dll',
    '/reference:System.IO.Compression.FileSystem.dll',
    '/reference:System.Web.Extensions.dll'
)
if (Test-Path -LiteralPath $IconPath) {
    $cscArgs += ("/win32icon:{0}" -f $IconPath)
}
$cscArgs += $ProgramCs

& $CscExe @cscArgs
if ($LASTEXITCODE -ne 0) {
    throw "csc.exe compilation failed with exit code $LASTEXITCODE"
}

$fi = Get-Item -LiteralPath $OutExe
$sha = (Get-FileHash -LiteralPath $OutExe -Algorithm SHA256).Hash.ToLowerInvariant()
Write-Host ("[OK] Built: {0}" -f $fi.FullName) -ForegroundColor Green
Write-Host ("     Size : {0:N0} bytes ({1:N1} MB)" -f $fi.Length, ($fi.Length / 1MB)) -ForegroundColor Green
Write-Host ("     SHA256: {0}" -f $sha) -ForegroundColor Cyan
