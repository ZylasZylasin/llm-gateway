@echo off
rem ============================================================
rem  LLM Gateway - Windows standalone launcher
rem
rem  THIS WINDOW IS THE SERVER PROCESS.
rem  Closing it stops the gateway immediately.
rem
rem  IMPORTANT: keep this file pure ASCII.
rem  cmd.exe misparses multi-byte characters in .bat files under
rem  "chcp 65001" (a well-known cmd bug): it counts bytes instead
rem  of characters, gets out of sync, and can swallow the brackets
rem  of an if-block. The batch then aborts BEFORE reaching pause,
rem  which looks like "window flashes and closes".
rem  All Chinese output is printed by scripts\launch.js instead.
rem
rem  All real logic lives in scripts\launch.js:
rem    - read gateway.env
rem    - check port / detect an already running instance
rem    - probe upstreams
rem    - write run\gateway.pid
rem    - load app\proxy.js in this same process
rem ============================================================

setlocal
chcp 65001 >nul 2>&1
title LLM Gateway
cd /d "%~dp0"
echo.
echo   ================================================
echo    LLM Gateway
echo   ================================================
echo    Author : Zylas
echo    GitHub : https://github.com/ZylasZylasin
echo    Website: https://www.zzoppi.top
echo   ================================================
echo.

if not exist "%~dp0runtime\node.exe" goto nonode

"%~dp0runtime\node.exe" "%~dp0scripts\launch.js"
goto end

:nonode
echo.
echo   [ERROR] runtime\node.exe not found.
echo.
echo   The zip was not extracted completely, or antivirus removed it.
echo   Please extract the whole zip again into a plain local folder,
echo   for example D:\llm-gateway-win, and run this file again.
echo.

:end
echo.
echo   Log file: run\last-launch.log
pause
endlocal
exit /b 0
