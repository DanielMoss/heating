@echo off
rem Keeps the towel rail controller running: restarts it 10 seconds after it stops.
rem Started hidden at log-on by "Towel rail controller.vbs" in the Startup folder.
cd /d "%~dp0"
rem If the controller is already listening on port 8080, another copy of this loop is running: leave it be.
netstat -ano -p tcp | findstr /r /c:":8080 .*LISTENING" > nul && goto :eof
:loop
echo %date% %time% starting controller>> server.log
"C:\Program Files\nodejs\node.exe" server.mjs >> server.log 2>&1
rem Exit code 3 means another copy is already running: don't start a second one.
if %errorlevel%==3 goto :eof
echo %date% %time% controller stopped (exit code %errorlevel%), restarting in 10 seconds>> server.log
ping -n 11 127.0.0.1 > nul
goto loop
