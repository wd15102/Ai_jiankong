@echo off
chcp 65001 >nul
cd /d "%~dp0.."
node tools\ys7app_renew.js %*
exit /b %errorlevel%
