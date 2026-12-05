@echo off
rem ============================================================
rem  Diagnostic launcher - use ONLY if start-gateway.bat closes
rem  instantly and you see nothing.
rem
rem  Differences from start-gateway.bat:
rem    - prints the node path and the exit code explicitly
rem    - dumps run\last-launch.log at the end
rem    - always ends with pause, so the window cannot vanish
rem
rem  Send a photo of this window if it still fails.
rem ============================================================

setlocal
chcp 65001 >nul 2>&1
title LLM Gateway - diagnostic
cd /d "%~dp0"

echo.
echo   ==== DIAGNOSTIC LAUNCH ====
echo   folder : %~dp0
echo   node   : "%~dp0runtime\node.exe"
echo.

if not exist "%~dp0runtime\node.exe" goto nonode

"%~dp0runtime\node.exe" "%~dp0scripts\launch.js"
echo.
echo   node exit code: %errorlevel%
echo.
echo   ---- run\last-launch.log ----
if exist "%~dp0run\last-launch.log" type "%~dp0run\last-launch.log"
echo   ---- end of log ----
goto end

:nonode
echo   [ERROR] runtime\node.exe not found in the folder above.
echo   The package is incomplete. Extract the zip again.

:end
echo.
pause
endlocal
exit /b 0
