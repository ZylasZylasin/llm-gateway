@echo off
rem Keep the gateway alive: restart it automatically if it crashes.
rem Closing this window stops the guard (the gateway keeps running).
cd /d "%~dp0"
if not exist "runtime\node.exe" (
  echo [ERROR] runtime\node.exe not found.
  pause
  exit /b 1
)
echo Starting gateway with auto-restart...
echo Close this window to stop the guard.
runtime\node.exe scripts\guard.js
pause
