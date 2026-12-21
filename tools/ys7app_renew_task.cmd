@echo off
chcp 65001 >nul
set NODE_OPTIONS=--no-warnings
cd /d "%~dp0.."
if not exist data\logs mkdir data\logs
rem node 直接写日志文件: 控制台重定向到计划任务(无控制台/隐藏窗口)时不可靠
node tools\ys7app_renew.js %* > data\logs\ys7app_renew.log 2>&1
exit /b %errorlevel%
