@echo off
REM Jaljeevika - online database / storage from the command line (uses .env.cloud).
REM   cloud.bat status      cloud.bat users      cloud.bat list waterbody --limit 5      cloud.bat --help
cd /d "D:\Jaljeevika\wter body mapping app"
python tools\cloud_cli.py %*
