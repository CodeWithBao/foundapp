@echo off
setlocal
where node >nul 2>nul
if errorlevel 1 (echo UniFind requires Node.js24 LTS. Install it yourself and retry. & exit /b 1)
node -e "if(Number(process.versions.node.split('.')[0])<24)process.exit(1)"
if errorlevel 1 (echo UniFind requires Node.js24 LTS or newer. & exit /b 1)
node "%~dp0scripts\portable\unifind.mjs" start --mode failover-staging %*
exit /b %ERRORLEVEL%
