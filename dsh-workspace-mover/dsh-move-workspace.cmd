@echo off
chcp 65001 >nul
setlocal
title DSH 工作区改名 / 移动
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0run.ps1" %*
set CODE=%ERRORLEVEL%
echo.
if not "%CODE%"=="0" (
  echo 退出码 %CODE%。日志在 %~dp0logs
)
pause
