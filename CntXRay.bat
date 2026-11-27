@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [CntXRay] Node.js 20+ is required. Download from https://nodejs.org/
  pause
  exit /b 1
)

if not exist "dist\src\cli.js" (
  echo [CntXRay] First-time setup: installing and building...
  call npm install
  if errorlevel 1 (
    echo [CntXRay] Build failed.
    pause
    exit /b 1
  )
)

echo [CntXRay] Starting Web UI...
node dist\src\cli.js ui .
if errorlevel 1 (
  echo [CntXRay] Exited with error.
  pause
)
