@echo off
rem ============================================================
rem  LLM Gateway - independent outbound relay (for per-process VPN)
rem
rem  Keep this file pure ASCII + CRLF.
rem  This window is the relay process; closing it stops the relay.
rem  It runs runtime\outbound-relay.exe (a copy of node.exe) so a
rem  per-process split-tunnel VPN can select it by itself.
rem ============================================================
setlocal
chcp 65001 >nul 2>&1
title Outbound Relay (LLM Gateway)
cd /d "%~dp0"

if not exist "%~dp0runtime\outbound-relay.exe" goto noexe
if not exist "%~dp0scripts\outbound-relay.js" goto nojs

"%~dp0runtime\outbound-relay.exe" "%~dp0scripts\outbound-relay.js"
goto end

:noexe
echo.
echo   [ERROR] runtime\outbound-relay.exe not found.
echo   It should be a copy of runtime\node.exe. See USAGE.txt.
echo.
goto end

:nojs
echo.
echo   [ERROR] scripts\outbound-relay.js not found.
echo.

:end
echo.
pause
endlocal
exit /b 0