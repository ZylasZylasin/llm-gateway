@echo off
rem ============================================================
rem  LLM Gateway - force stop
rem
rem  Kills ONLY this gateway:
rem    1) the PID recorded in run\gateway.pid
rem    2) a node process listening on the configured port
rem  Other Node programs on this machine are not touched.
rem
rem  Keep this file pure ASCII (see start-gateway.bat header).
rem ============================================================

setlocal
chcp 65001 >nul 2>&1
title LLM Gateway - stopping
cd /d "%~dp0"

if not exist "%~dp0runtime\node.exe" goto nonode

"%~dp0runtime\node.exe" "%~dp0scripts\stop.js"
goto end

:nonode
echo.
echo   [ERROR] runtime\node.exe not found.
echo   Please extract the whole zip again.
echo.

:end
echo.
pause
endlocal
exit /b 0
