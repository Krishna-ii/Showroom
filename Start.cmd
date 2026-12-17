@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
 if exist "%APPDATA%\fnm\node-versions\v24.23.0\installation\node.exe" (
  set "PATH=%APPDATA%\fnm\node-versions\v24.23.0\installation;%PATH%"
 ) else (
  echo Node.js 24 was not found. Install Node.js 24 and try again.
  pause
  exit /b 1
 )
)
powershell -NoProfile -Command "if (!(Test-Path data.db) -or ((Get-Item data.db).Length -lt 1)) { $p=Read-Host 'Choose the admin password, at least 6 characters' -AsSecureString; $env:ADMIN_PW=[Net.NetworkCredential]::new('', $p).Password; if ($env:ADMIN_PW.Trim().Length -lt 6) {throw 'Password too short'} }; node server.js"
pause
