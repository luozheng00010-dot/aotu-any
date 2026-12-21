@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul
call "%~dp0..\启动AI流程画布.cmd"
exit /b %ERRORLEVEL%
