@echo off
cd /d "%~dp0"
title VITAL v5 Windows Game Detector
py -c "import psutil" >nul 2>nul
if errorlevel 1 (
  echo Installing VITAL requirements...
  py -m pip install -r requirements.txt
  if errorlevel 1 (
    echo.
    echo Could not install requirements. Make sure Python is installed and try again.
    pause
    exit /b 1
  )
)
echo.
echo Starting VITAL v5 website and game detector...
echo If the optional tray icon is installed, VITAL will also appear in the system tray.
echo You can enable "Auto-start with Windows" inside VITAL Settings instead of using the Startup folder manually.
start "" http://127.0.0.1:8765
py helper.py
pause
