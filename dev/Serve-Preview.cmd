@echo off
rem Double-click wrapper for Serve-Preview.ps1.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Serve-Preview.ps1" %*
