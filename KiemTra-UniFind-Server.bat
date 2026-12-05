@echo off
setlocal
where node >nul 2>nul
if errorlevel 1 (echo UniFind requires Node.js24 LTS. Install it yourself and retry. & exit /b 1)
node "%~dp0scripts\portable\unifind.mjs" status --mode failover-staging %*
exit /b %ERRORLEVEL%
