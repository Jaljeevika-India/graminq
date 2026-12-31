@echo off
REM Jaljeevika - copy the online settings (.env.cloud) into the Vercel project. Run after setup_cloud.bat.
REM Values go to the Vercel CLI directly and are never shown on screen.
cd /d "D:\Jaljeevika\wter body mapping app"
python tools\vercel_env.py
echo.
pause
