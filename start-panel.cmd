@echo off
rem sing-box panel - foreground launcher (console visible, for debugging)
rem daily use: start-panel-hidden.vbs or scheduled task SingboxPanel
setlocal
set "ROOT=%~dp0"
cd /d "%ROOT%"
set "NODE="
if exist "%ROOT%data\node-path.txt" set /p NODE=<"%ROOT%data\node-path.txt"
if not defined NODE set "NODE=node.exe"
echo [panel] root = %ROOT%
echo [panel] node = %NODE%
echo [panel] UI   = http://127.0.0.1:9091
echo.
"%NODE%" server.mjs
echo.
echo [panel] exited, code %ERRORLEVEL%
pause