@echo off
setlocal
title SOLIDWORKS 2026 MCP - Gemini Cloud HTTPS Tunnel
pushd "%~dp0"

net session >nul 2>&1
if errorlevel 1 (
    echo [WARN] Not running as Administrator.
    echo [WARN] If SOLIDWORKS 2026 runs elevated, right-click tunnel.bat and choose Run as administrator.
    echo.
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\gemini-tunnel.ps1" %*
set "EXIT_CODE=%errorlevel%"
popd
pause
exit /b %EXIT_CODE%
