@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在启动 AI 聊天室（群主：Antigravity / agy）...
start "" cmd /c "timeout /t 2 >nul & start http://127.0.0.1:4399"
node src\server.mjs
