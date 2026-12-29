@echo off
setlocal
title SolidWorks 2026 MCP Full Test Suite
pushd "%~dp0"

net session >nul 2>&1
if errorlevel 1 (
    echo [WARN] Not running as Administrator.
    echo [WARN] If SOLIDWORKS 2026 runs elevated, right-click test.bat and choose Run as administrator.
    echo.
)

where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js not found. Please install Node.js 18+.
    popd
    pause
    exit /b 1
)

node "%~dp0solidworks-mcp\test-full-suite.mjs" %*
set "EXIT_CODE=%errorlevel%"
popd
pause
exit /b %EXIT_CODE%
