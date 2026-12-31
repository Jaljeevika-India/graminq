@echo off
REM ---------------------------------------------------------------
REM  Jaljeevika Water Body GIS - one-time online setup (Supabase)
REM  Double-click. It asks for your Supabase database password and
REM  secret key (hidden typing, saved only in .env.cloud on this PC),
REM  then creates the tables and uploads the data. Keep the local
REM  database running (start_demo.bat) while this runs.
REM ---------------------------------------------------------------
cd /d "D:\Jaljeevika\wter body mapping app"
python tools\cloud_setup.py %*
echo.
pause
