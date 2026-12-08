@echo off
chcp 65001 >nul 2>&1
cd /d "%~dp0"
echo === 飞利浦 IoT 监控轮询服务 ===
node philips_monitor.js 60
pause
