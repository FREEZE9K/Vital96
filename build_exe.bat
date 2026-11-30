@echo off
cd /d "%~dp0"
title Build VITAL.exe
echo ============================================
echo  Building VITAL.exe - one single app file
echo ============================================
echo.
echo Installing what the build needs (first time only)...
py -m pip install -r requirements.txt pyinstaller
if errorlevel 1 (
  echo.
  echo Could not install the build tools. Make sure Python is installed from python.org and "Add Python to PATH" was ticked.
  pause
  exit /b 1
)
echo.
echo Building... this can take 1-3 minutes.
py -m PyInstaller --clean --noconfirm VITAL.spec
if errorlevel 1 (
  echo.
  echo The build failed - see the messages above.
  pause
  exit /b 1
)
copy /y vital_settings.json dist\vital_settings.json >nul
echo.
echo ============================================
echo  DONE!  Your app is:  dist\VITAL.exe
echo.
echo  - Double-click VITAL.exe to run it. It opens
echo    http://127.0.0.1:8765 in your browser by itself.
echo  - No Python needed on the computer that runs it.
echo  - Your sessions and settings are saved NEXT TO
echo    VITAL.exe (vital_sessions.json), so keep the
echo    exe in its own folder, e.g. Desktop\VITAL
echo  - Publish by uploading ONLY dist\VITAL.exe
echo    (GitHub Releases, itch.io, Google Drive...)
echo ============================================
pause
