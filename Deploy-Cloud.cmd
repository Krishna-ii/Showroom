@echo off
setlocal
cd /d "%~dp0"
set "PATH=%APPDATA%\fnm\node-versions\v24.23.0\installation;%ProgramFiles%\nodejs;%PATH%"
echo Cloudflare installation - empty cloud database, no desktop records uploaded.
node cloud\test.mjs >nul
if errorlevel 1 goto fail
if "%~1"=="--check" exit /b 0
cd cloud
call npx.cmd --yes wrangler@4 login
if errorlevel 1 goto fail
node keys.mjs
if errorlevel 1 goto fail
for /f %%i in ('node -p "JSON.parse(require('fs').readFileSync('wrangler.jsonc')).name"') do set "SHOPNAME=%%i"
if not defined SHOPNAME goto fail
echo Save the initial password privately. Keep the keys file for future updates.
choice /M "Deploy this test installation to your Cloudflare account"
if errorlevel 2 exit /b 1
call npx.cmd --yes wrangler@4 deploy --secrets-file "%LOCALAPPDATA%\ShowroomCloud\%SHOPNAME%.json"
if errorlevel 1 goto fail
echo Open the workers.dev URL above and test admin login before using the app.
pause
exit /b 0
:fail
echo Deployment incomplete. Share only the error, never your password or keys.
pause
exit /b 1
