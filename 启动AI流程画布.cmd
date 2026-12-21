@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0app" || exit /b 1
set "ELECTRON_RUN_AS_NODE="
set "ELECTRON=%~dp0app\node_modules\electron\dist\electron.exe"
set "LOCAL_DATA=%~dp0数据"
set "TEMP=%LOCAL_DATA%\runtime\temp"
set "TMP=%TEMP%"
if not exist "%TEMP%" mkdir "%TEMP%"
if not exist "%ELECTRON%" goto missing
if not exist "%~dp0engine\.venv\Scripts\python.exe" goto missing
start "" "%ELECTRON%" "--user-data-dir=%LOCAL_DATA%" "%~dp0app"
exit /b %ERRORLEVEL%
:missing
echo 找不到本地 Electron 或 Python，请检查重构版的 app 和 engine 目录是否完整。
pause
exit /b 1
