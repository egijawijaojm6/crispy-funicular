@echo off
rem Double-click to start the server (Node.js 20.12+ required)
chcp 65001 > nul
cd /d "%~dp0"
node server.js
pause
