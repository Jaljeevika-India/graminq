@echo off
REM ---------------------------------------------------------------
REM  Jaljeevika Water Body GIS - start everything for a local demo
REM  Double-click this file. Three windows open (database, API, web);
REM  keep them open. The browser opens at http://localhost:5173
REM ---------------------------------------------------------------
set APP=D:\Jaljeevika\wter body mapping app
set PG=D:\Jaljeevika\pgsql\bin

echo Starting database (PostgreSQL + PostGIS, port 5440)...
"%PG%\pg_ctl.exe" status -D "D:\Jaljeevika\pgdata" >nul 2>&1
if errorlevel 1 (
  "%PG%\pg_ctl.exe" -D "D:\Jaljeevika\pgdata" -o "-p 5440 -c listen_addresses=localhost" -l "D:\Jaljeevika\pgsql_dl\server.log" start
) else (
  echo Database is already running.
)

echo Starting API (port 8000)...
start "Jaljeevika API" cmd /k "cd /d "%APP%\backend" && python -m uvicorn app.main:app --port 8000"

echo Starting website (port 5173)...
start "Jaljeevika Web" cmd /k "cd /d "%APP%\frontend" && npm run dev"

timeout /t 8 /nobreak >nul
start "" http://localhost:5173
echo.
echo Ready: http://localhost:5173   (close the two server windows to stop)
