@echo off
setlocal
cd /d "%~dp0"
set "PATH=%APPDATA%\fnm\node-versions\v24.23.0\installation;%ProgramFiles%\nodejs;%PATH%"
node cloud\backup-test.mjs || goto failed
node cloud\drive-test.mjs || goto failed
node cloud\test.mjs || goto failed
node cloud\connect.mjs || goto failed
cd cloud
call npx.cmd --yes wrangler@4 deploy --keep-vars || goto failed
echo Open Daily checks as Admin and select Back up now. Verify the file in Google Drive.
pause
exit /b 0
:failed
echo Setup incomplete. Check the message above before retrying.
pause
exit /b 1
