param(
    [int]$BridgePort = 18766,
    [int]$ProxyPort = 18767,
    [ValidateSet('auto', 'localhostrun', 'cloudflared')]
    [string]$TunnelProvider = 'auto',
    [string]$CloudflareToken = '',
    [string]$Protocol = 'http2',
    [switch]$NoAuth,
    [switch]$SelfTestOnly
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$BaseDir = Split-Path -Parent $ScriptDir
$RuntimeDir = Join-Path $BaseDir 'runtime'
$BridgeScript = Join-Path $BaseDir 'server.mjs'
$ProxyScript = Join-Path $BaseDir 'src\mcp-oauth-proxy.mjs'
$CloudflaredPath = Join-Path $BaseDir 'bin\cloudflared.exe'
$PinFile = Join-Path $RuntimeDir 'oauth-pin.txt'
$TunnelInfoFile = Join-Path $RuntimeDir 'gemini-tunnel-info.json'
$BridgeStdout = Join-Path $RuntimeDir 'tunnel-bridge-stdout.log'
$BridgeStderr = Join-Path $RuntimeDir 'tunnel-bridge-stderr.log'
$ProxyStdout = Join-Path $RuntimeDir 'tunnel-proxy-stdout.log'
$ProxyStderr = Join-Path $RuntimeDir 'tunnel-proxy-stderr.log'
$TunnelOutLog = Join-Path $RuntimeDir 'tunnel-provider-stdout.log'
$TunnelErrLog = Join-Path $RuntimeDir 'tunnel-provider-stderr.log'

if (-not (Test-Path -LiteralPath $RuntimeDir)) {
    New-Item -ItemType Directory -Path $RuntimeDir -Force | Out-Null
}

# Locate bundled portable node.exe first, then system node.exe
$NodeExe = ''
$bundledNode = Join-Path $RuntimeDir 'node\node.exe'
if (Test-Path -LiteralPath $bundledNode) {
    $NodeExe = $bundledNode
} else {
    $nc = Get-Command node -ErrorAction SilentlyContinue
    if ($nc) { $NodeExe = $nc.Source }
}
if ([string]::IsNullOrWhiteSpace($NodeExe) -or -not (Test-Path -LiteralPath $NodeExe)) {
    throw 'Node.js runtime not found (expected runtime\node\node.exe or system node).'
}

if (-not (Test-Path -LiteralPath $BridgeScript)) { throw "Missing server.mjs: $BridgeScript" }
if (-not (Test-Path -LiteralPath $ProxyScript)) { throw "Missing src\mcp-oauth-proxy.mjs: $ProxyScript" }
if (-not (Test-Path -LiteralPath $CloudflaredPath)) {
    $cfOnPath = Get-Command cloudflared -ErrorAction SilentlyContinue
    if ($cfOnPath) { $CloudflaredPath = $cfOnPath.Source }
}
$sshCmd = Get-Command ssh.exe -ErrorAction SilentlyContinue

function Test-TcpPortOpen {
    param([int]$Port)
    try {
        $client = New-Object System.Net.Sockets.TcpClient
        $ar = $client.BeginConnect('127.0.0.1', $Port, $null, $null)
        $ok = $ar.AsyncWaitHandle.WaitOne(300)
        if ($ok -and $client.Connected) { $client.Close(); return $true }
        $client.Close()
        return $false
    } catch { return $false }
}

$bridgeProc = $null
$proxyProc = $null
$tunnelProc = $null
$startedOwnBridge = $false

try {
    Write-Host '======================================================================' -ForegroundColor Cyan
    Write-Host '  SOLIDWORKS 2026 MCP -> Gemini Desktop Connector (OAuth 2.1 + HTTPS)' -ForegroundColor Cyan
    Write-Host '======================================================================' -ForegroundColor Cyan

    # 1. Ensure local SolidWorks MCP Bridge (127.0.0.1:18766/mcp) is up
    if (Test-TcpPortOpen -Port $BridgePort) {
        Write-Host ("[1/3] Reusing running SolidWorks MCP Bridge on 127.0.0.1:{0}" -f $BridgePort) -ForegroundColor Green
    } else {
        Write-Host ("[1/3] Starting SolidWorks MCP Bridge on 127.0.0.1:{0}..." -f $BridgePort) -ForegroundColor Cyan
        $env:BRIDGE_PORT = "$BridgePort"
        $bridgeProc = Start-Process -FilePath $NodeExe -ArgumentList ('"{0}"' -f $BridgeScript) -WorkingDirectory $BaseDir -RedirectStandardOutput $BridgeStdout -RedirectStandardError $BridgeStderr -NoNewWindow -PassThru
        $startedOwnBridge = $true

        $deadline = [DateTime]::UtcNow.AddSeconds(15)
        while ([DateTime]::UtcNow -lt $deadline) {
            if ($bridgeProc.HasExited) {
                $err = Get-Content -LiteralPath $BridgeStderr -Raw -ErrorAction SilentlyContinue
                throw "server.mjs exited early:`n$err"
            }
            if (Test-TcpPortOpen -Port $BridgePort) { break }
            Start-Sleep -Milliseconds 150
        }
        if (-not (Test-TcpPortOpen -Port $BridgePort)) {
            throw "Timed out waiting for SolidWorks MCP Bridge on 127.0.0.1:$BridgePort"
        }
        Write-Host ("      SolidWorks MCP Bridge ready (PID {0})" -f $bridgeProc.Id) -ForegroundColor Green
    }

    # 2. Start OAuth 2.1 + PKCE + 6-digit PIN reverse proxy
    if (Test-TcpPortOpen -Port $ProxyPort) {
        throw "Proxy port 127.0.0.1:$ProxyPort is already in use. Close any existing tunnel window first."
    }
    Write-Host ("[2/3] Starting OAuth 2.1 + PKCE reverse proxy on 127.0.0.1:{0}..." -f $ProxyPort) -ForegroundColor Cyan
    $proxyArgs = @(
        ('"{0}"' -f $ProxyScript),
        '--listen', ("127.0.0.1:{0}" -f $ProxyPort),
        '--upstream', ("http://127.0.0.1:{0}/mcp" -f $BridgePort),
        '--pin-file', ('"{0}"' -f $PinFile),
        '--public-url-file', ('"{0}"' -f $TunnelInfoFile)
    )
    if ($NoAuth) { $proxyArgs += '--no-auth' }

    if (Test-Path -LiteralPath $PinFile) { Remove-Item -LiteralPath $PinFile -Force -ErrorAction SilentlyContinue }
    $proxyProc = Start-Process -FilePath $NodeExe -ArgumentList ($proxyArgs -join ' ') -WorkingDirectory $BaseDir -RedirectStandardOutput $ProxyStdout -RedirectStandardError $ProxyStderr -NoNewWindow -PassThru

    $deadline = [DateTime]::UtcNow.AddSeconds(10)
    while ([DateTime]::UtcNow -lt $deadline) {
        if ($proxyProc.HasExited) {
            $err = Get-Content -LiteralPath $ProxyStderr -Raw -ErrorAction SilentlyContinue
            throw "OAuth proxy exited early:`n$err"
        }
        if ((Test-TcpPortOpen -Port $ProxyPort) -and (Test-Path -LiteralPath $PinFile)) { break }
        Start-Sleep -Milliseconds 150
    }
    if (-not (Test-TcpPortOpen -Port $ProxyPort)) {
        throw "Timed out waiting for OAuth proxy on 127.0.0.1:$ProxyPort"
    }
    $pin = ([System.IO.File]::ReadAllText($PinFile, [System.Text.Encoding]::UTF8)).Trim()
    Write-Host ("      OAuth proxy ready (PID {0})" -f $proxyProc.Id) -ForegroundColor Green

    # 3. Start HTTPS Tunnel -> 127.0.0.1:ProxyPort
    function Start-LocalhostRunTunnel {
        if (-not $sshCmd) { return $null }
        foreach ($f in @($TunnelOutLog, $TunnelErrLog)) {
            if (Test-Path -LiteralPath $f) { Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue }
        }
        $sshArgs = '-T -o StrictHostKeyChecking=no -o UserKnownHostsFile=NUL -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes -o ConnectTimeout=12 -R 80:127.0.0.1:{0} nokey@localhost.run' -f $ProxyPort
        $proc = Start-Process -FilePath $sshCmd.Source -ArgumentList $sshArgs -WorkingDirectory $BaseDir -RedirectStandardOutput $TunnelOutLog -RedirectStandardError $TunnelErrLog -NoNewWindow -PassThru
        $deadline = [DateTime]::UtcNow.AddSeconds(20)
        while ([DateTime]::UtcNow -lt $deadline) {
            if ($proc.HasExited) { return $null }
            if (Test-Path -LiteralPath $TunnelOutLog) {
                $txt = Get-Content -LiteralPath $TunnelOutLog -Raw -ErrorAction SilentlyContinue
                if ($txt -match 'https://[a-z0-9.-]+\.lhr\.life') {
                    return @{ proc = $proc; origin = $Matches[0]; provider = 'localhost.run' }
                }
            }
            Start-Sleep -Milliseconds 250
        }
        if (-not $proc.HasExited) { try { $proc.Kill() } catch {} }
        return $null
    }

    function Start-CloudflaredTunnel {
        if (-not (Test-Path -LiteralPath $CloudflaredPath)) { return $null }
        if (Test-Path -LiteralPath $TunnelErrLog) { Remove-Item -LiteralPath $TunnelErrLog -Force -ErrorAction SilentlyContinue }
        if (-not [string]::IsNullOrWhiteSpace($CloudflareToken)) {
            $cfArgs = 'tunnel --no-autoupdate --protocol {0} run --token {1}' -f $Protocol, $CloudflareToken.Trim()
            $proc = Start-Process -FilePath $CloudflaredPath -ArgumentList $cfArgs -WorkingDirectory $BaseDir -RedirectStandardError $TunnelErrLog -NoNewWindow -PassThru
            Start-Sleep -Seconds 3
            if ($proc.HasExited) { return $null }
            return @{ proc = $proc; origin = '(your-cloudflare-named-tunnel-hostname)'; provider = 'cloudflared-named' }
        }
        $cfArgs = 'tunnel --no-autoupdate --protocol {0} --url http://127.0.0.1:{1}' -f $Protocol, $ProxyPort
        $proc = Start-Process -FilePath $CloudflaredPath -ArgumentList $cfArgs -WorkingDirectory $BaseDir -RedirectStandardError $TunnelErrLog -NoNewWindow -PassThru
        $deadline = [DateTime]::UtcNow.AddSeconds(25)
        while ([DateTime]::UtcNow -lt $deadline) {
            if ($proc.HasExited) { return $null }
            if (Test-Path -LiteralPath $TunnelErrLog) {
                $txt = Get-Content -LiteralPath $TunnelErrLog -Raw -ErrorAction SilentlyContinue
                if ($txt -match 'https://[a-z0-9-]+\.trycloudflare\.com' -and $txt -match 'Registered tunnel connection') {
                    return @{ proc = $proc; origin = $Matches[0]; provider = 'cloudflared-quick' }
                }
            }
            Start-Sleep -Milliseconds 300
        }
        if (-not $proc.HasExited) { try { $proc.Kill() } catch {} }
        return $null
    }

    $tunnelRes = $null
    if (-not [string]::IsNullOrWhiteSpace($CloudflareToken) -or $TunnelProvider -eq 'cloudflared') {
        Write-Host ("[3/3] Opening Cloudflare HTTPS tunnel (protocol={0})..." -f $Protocol) -ForegroundColor Cyan
        $tunnelRes = Start-CloudflaredTunnel
        if ($null -eq $tunnelRes -and $TunnelProvider -eq 'auto') {
            Write-Host '      Cloudflare unavailable, falling back to localhost.run SSH TLS tunnel...' -ForegroundColor Yellow
            $tunnelRes = Start-LocalhostRunTunnel
        }
    } elseif ($TunnelProvider -eq 'localhostrun') {
        Write-Host '[3/3] Opening localhost.run HTTPS tunnel (SSH TLS)...' -ForegroundColor Cyan
        $tunnelRes = Start-LocalhostRunTunnel
    } else {
        Write-Host '[3/3] Opening HTTPS tunnel (localhost.run primary, cloudflared fallback)...' -ForegroundColor Cyan
        $tunnelRes = Start-LocalhostRunTunnel
        if ($null -eq $tunnelRes) {
            Write-Host '      localhost.run unavailable, falling back to cloudflared...' -ForegroundColor Yellow
            $tunnelRes = Start-CloudflaredTunnel
        }
    }

    if ($null -eq $tunnelRes) {
        $errLog = Get-Content -LiteralPath $TunnelErrLog -Raw -ErrorAction SilentlyContinue
        throw "Failed to open HTTPS tunnel. Ensure OpenSSH ssh.exe or cloudflared is available. Details:`n$errLog"
    }
    $tunnelProc = $tunnelRes.proc
    $publicOrigin = $tunnelRes.origin
    $activeProvider = $tunnelRes.provider
    Write-Host ("      Tunnel ready via {0}: {1}" -f $activeProvider, $publicOrigin) -ForegroundColor Green

    $publicMcpUrl = "$publicOrigin/mcp"
    $encodedUrl = [System.Uri]::EscapeDataString($publicMcpUrl)
    $geminiConnectUrl = "https://gemini.google.com/customize/connectors?mcp_url=$encodedUrl"

    $tunnelInfo = [ordered]@{
        provider           = $activeProvider
        public_origin      = $publicOrigin
        mcp_url            = $publicMcpUrl
        gemini_connect_url = $geminiConnectUrl
        pairing_pin        = if ($NoAuth) { '(no-auth)' } else { $pin }
        auth_mode          = if ($NoAuth) { 'no-auth' } else { 'oauth2.1-pkce-pin' }
        local_mcp_url      = "http://127.0.0.1:$BridgePort/mcp"
        local_proxy_url    = "http://127.0.0.1:$ProxyPort"
        started_at         = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
    }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($TunnelInfoFile, ($tunnelInfo | ConvertTo-Json -Depth 5), $utf8NoBom)

    Write-Host ''
    Write-Host '======================================================================' -ForegroundColor Green
    Write-Host '  READY! Paste into Gemini Desktop -> Customize -> Connectors -> + Custom' -ForegroundColor Green
    Write-Host '======================================================================' -ForegroundColor Green
    Write-Host ("  MCP Server URL : {0}" -f $publicMcpUrl) -ForegroundColor Yellow
    if (-not $NoAuth) {
        Write-Host ("  Pairing PIN    : {0}  (enter this in the browser OAuth screen)" -f $pin) -ForegroundColor Magenta
    }
    Write-Host ("  Direct Link    : {0}" -f $geminiConnectUrl) -ForegroundColor Cyan
    Write-Host ("  Web Console    : http://127.0.0.1:{0}" -f $BridgePort) -ForegroundColor White
    Write-Host ("  Info Saved To  : {0}" -f $TunnelInfoFile) -ForegroundColor DarkGray
    Write-Host '----------------------------------------------------------------------'
    Write-Host '  Keep this window open while using Gemini Desktop MCP. Press Ctrl+C to stop.' -ForegroundColor DarkGray

    if ($SelfTestOnly) {
        Write-Host '[SelfTestOnly] Tunnel + OAuth proxy + Bridge /mcp verified up; exiting cleanly.' -ForegroundColor Green
        exit 0
    }

    while (-not $tunnelProc.HasExited -and -not $proxyProc.HasExited) {
        Start-Sleep -Milliseconds 500
    }
    Write-Host '[WARN] Tunnel or proxy process exited unexpectedly.' -ForegroundColor Yellow
} finally {
    foreach ($proc in @($tunnelProc, $proxyProc)) {
        if ($proc -and -not $proc.HasExited) {
            try { & taskkill.exe /PID $proc.Id /T /F 2>$null | Out-Null } catch {}
        }
    }
    if ($startedOwnBridge -and $bridgeProc -and -not $bridgeProc.HasExited) {
        try { & taskkill.exe /PID $bridgeProc.Id /T /F 2>$null | Out-Null } catch {}
    }
}
