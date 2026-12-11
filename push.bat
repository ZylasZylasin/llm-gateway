@echo off
rem ============================================================
rem  LLM Gateway - push this repository to GitHub
rem
rem  Keep this file pure ASCII. cmd.exe miscounts bytes for
rem  multi-byte characters under "chcp 65001" and can break
rem  if-blocks, which makes the window close instantly.
rem  All messages here are English on purpose.
rem ============================================================
setlocal
chcp 65001 >nul 2>&1
cd /d "%~dp0"

echo.
echo ================================================
echo    LLM Gateway  -  Push to GitHub
echo ================================================
echo.

where git >nul 2>nul
if errorlevel 1 goto :nogit

if exist ".git" goto :havegit

echo [1/4] Initializing repository...
git init
git branch -M main
git remote add origin https://github.com/ZylasZylasin/llm-gateway.git
goto :identity

:havegit
echo [1/4] Existing .git found, skipping init.
git remote get-url origin >nul 2>nul
if errorlevel 1 git remote add origin https://github.com/ZylasZylasin/llm-gateway.git

:identity
rem Use --local so the global git identity is never touched.
git config user.name >nul 2>nul
if errorlevel 1 git config --local user.name "Zylas"
git config user.email >nul 2>nul
if errorlevel 1 git config --local user.email "zylas.zzoppi@outlook.com"

echo [2/4] Staging files...
git add -A

echo [3/4] Committing...
git commit -m "chore: init llm-gateway v22-r18"
if errorlevel 1 echo        Nothing new to commit, continuing to push.

echo [4/4] Pushing...
echo.
echo A browser window may open for GitHub sign-in on the first push.
echo.
git push -u origin main
if errorlevel 1 goto :pushfail

echo.
echo [DONE] https://github.com/ZylasZylasin/llm-gateway
echo.
echo Author : Zylas
echo GitHub : https://github.com/ZylasZylasin
echo Website: https://www.zzoppi.top
echo.
pause
exit /b 0

:nogit
echo.
echo [ERROR] git not found. Install Git for Windows first:
echo         https://git-scm.com/download/win
echo.
pause
exit /b 1

:pushfail
echo.
echo [ERROR] Push failed. Common causes:
echo   1. The GitHub repository llm-gateway does not exist yet.
echo   2. The repository already has README / LICENSE files.
echo   3. github.com is unreachable from this network.
echo.
pause
exit /b 1
