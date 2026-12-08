@echo off
rem Double-click wrapper for Start-Chrome.ps1, in case PowerShell policy blocks scripts.
set "PS=%~dp0Start-Chrome.ps1"
powershell -NoProfile -ExecutionPolicy Bypass -File "%PS%" %*
echo.
pause
