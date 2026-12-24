@echo off
chcp 65001 >nul
cd /d "%~dp0.."
if not exist data\logs mkdir data\logs
title AI Monitor - YS7 Auto Renew
:loop
node tools\ys7app_renew.js --watch >> data\logs\ys7app_renew_watch.log 2>&1
timeout /t 30 /nobreak >nul
goto loop
