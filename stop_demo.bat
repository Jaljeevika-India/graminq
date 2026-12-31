@echo off
REM Stops the local database. Close the "Jaljeevika API" and "Jaljeevika Web" windows yourself.
"D:\Jaljeevika\pgsql\bin\pg_ctl.exe" -D "D:\Jaljeevika\pgdata" stop
