@echo off
setlocal
title Gemini x SolidWorks MCP Bridge Console
pushd "%~dp0"

net session >nul 2>&1
if errorlevel 1 (
    echo [WARN] Not running as Administrator.
    echo [WARN] If SOLIDWORKS 2026 runs elevated, right-click start.bat and choose Run as administrator.
    echo.
)

where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js not found. Please install Node.js 18+.
    popd
    pause
    exit /b 1
)

echo Starting Gemini x SolidWorks MCP Bridge Console...
echo Console default: http://127.0.0.1:18766 (configurable in config.json)
echo.

node "%~dp0server.mjs" --open
set "EXIT_CODE=%errorlevel%"
popd
pause
exit /b %EXIT_CODE%
