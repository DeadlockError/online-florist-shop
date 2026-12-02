@echo off
cd /d "%~dp0"
echo Storefront URL: http://localhost:5000
echo Admin Backend Panel (Admin Only): http://localhost:5000/admin
netstat -ano | findstr ":5000 " | findstr "LISTENING" >nul 2>&1
if %errorlevel%==0 (
  echo Online Florist Shop System is already running at http://localhost:5000
  start "" http://localhost:5000
  goto :eof
)
echo Starting Online Florist Shop System (OFSS)...
start "" http://localhost:5000
node server.js
pause
