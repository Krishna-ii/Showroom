@echo off
setlocal
cd /d "%~dp0"
if not exist demo-data\demo.db node demo.js
if not exist demo-data\demo.db goto done
set "DB=demo-data\demo.db"
set "BACKUP_COPY_DIR="
set "HOST=127.0.0.1"
set "PORT=3100"
echo Demo only - http://127.0.0.1:3100 - admin / ShowroomDemo29
node server.js
:done
pause
