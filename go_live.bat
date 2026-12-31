@echo off
REM ---------------------------------------------------------------
REM  Jaljeevika Water Body GIS - put the app online in one go.
REM  Double-click. It asks for two things (typing/pasting is hidden):
REM    1. the Supabase DATABASE password
REM    2. the Supabase SECRET key (sb_secret_...)
REM  Then, without further questions:
REM    - creates the tables online and uploads the data (10-30 min)
REM    - sends the settings to Vercel (values never shown)
REM    - deploys https://jaljeevika-gis.vercel.app and checks it
REM  Keep the local database running (start_demo.bat) while this runs.
REM ---------------------------------------------------------------
cd /d "D:\Jaljeevika\wter body mapping app"

echo.
echo === 1 of 3: online database (Supabase) ===
python tools\cloud_setup.py
if errorlevel 1 goto failed

echo.
echo === 2 of 3: settings to Vercel ===
python tools\vercel_env.py
if errorlevel 1 goto failed

echo.
echo === 3 of 3: deploy ===
call vercel deploy --prod --yes
if errorlevel 1 goto failed

echo.
echo Checking the live site...
curl -s https://jaljeevika-gis.vercel.app/api/health
echo.
echo.
echo DONE: https://jaljeevika-gis.vercel.app
goto end

:failed
echo.
echo Stopped: see the message above. Fix it and double-click go_live.bat again (it is safe to repeat).

:end
echo.
pause
