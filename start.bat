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

set "NODE_EXE="
if exist "%~dp0runtime\node\node.exe" set "NODE_EXE=%~dp0runtime\node\node.exe"
if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined NODE_EXE (
    for /f "delims=" %%I in ('where node 2^>nul') do (
        if not defined NODE_EXE set "NODE_EXE=%%I"
    )
)
if not defined NODE_EXE (
    echo [ERROR] Node.js not found. Please reinstall SolidWorks_MCP_Setup or install Node.js 18+.
    popd
    pause
    exit /b 1
)

echo Starting Gemini x SolidWorks MCP Bridge Console...
echo Runtime: %NODE_EXE%
echo Console default: http://127.0.0.1:18766 (configurable in config.json)
echo.

"%NODE_EXE%" "%~dp0server.mjs" --open
set "EXIT_CODE=%errorlevel%"
popd
pause
exit /b %EXIT_CODE%
