@echo off
setlocal
cd /d "%~dp0"
set "PATH=%APPDATA%\fnm\node-versions\v24.23.0\installation;%ProgramFiles%\nodejs;%PATH%"
echo Checking the Showroom update...
node cloud\test.mjs
if errorlevel 1 goto failed
cd cloud
node -e "if(!process.env.SHOWROOM_WORKER || JSON.parse(require('fs').readFileSync('wrangler.jsonc','utf8')).name!==process.env.SHOWROOM_WORKER)process.exit(1)"
if errorlevel 1 goto failed
set "deployTool=npx.cmd --yes wrangler@4"
if /i "%~1"=="--check" (
  call %deployTool% deploy --keep-vars --dry-run
  if errorlevel 1 exit /b 1
  exit /b 0
)
call %deployTool% deploy --keep-vars
if errorlevel 1 goto failed
echo Update published. Open the URL above and refresh the page.
pause
exit /b 0
:failed
echo Update incomplete. Check the error above.
pause
exit /b 1
