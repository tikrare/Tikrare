@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js kurulu degil. https://nodejs.org adresinden LTS surumunu kur, sonra tekrar calistir.
  pause
  exit /b
)
if not exist node_modules (
  echo Ilk kurulum yapiliyor, 1-2 dakika surebilir...
  call npm install
)
node kopru.js
pause
