@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0.."
set "RUNTIME=.data\node-v24.15.0-win-x64"
if exist "%RUNTIME%\node.exe" if exist "%RUNTIME%\node_modules\npm\bin\npm-cli.js" goto portable
where node.exe >nul 2>nul
if errorlevel 1 goto install
node.exe -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)"
if not errorlevel 1 goto run

:install
echo 首次啟動，正在準備 Node.js，請保持網路連線...
if not exist ".data" mkdir ".data"
set "NODE_ARCHIVE=.data\node-%RANDOM%-%RANDOM%.zip"
curl.exe -q --fail --silent --show-error --retry 2 --max-time 180 --output "%NODE_ARCHIVE%" "https://nodejs.org/dist/v24.15.0/node-v24.15.0-win-x64.zip"
if errorlevel 1 goto failed
powershell.exe -NoProfile -NonInteractive -Command "$ErrorActionPreference='Stop'; $sha=[Security.Cryptography.SHA256]::Create(); $file=[IO.File]::OpenRead($env:NODE_ARCHIVE); try { $hash=[BitConverter]::ToString($sha.ComputeHash($file)).Replace('-','') } finally { $file.Dispose(); $sha.Dispose() }; if ($hash -ne 'cc5149eabd53779ce1e7bdc5401643622d0c7e6800ade18928a767e940bb0e62') { exit 1 }"
if errorlevel 1 goto failed
tar.exe -xf "%NODE_ARCHIVE%" -C ".data"
if errorlevel 1 goto failed
del /q "%NODE_ARCHIVE%"
:portable
set "PATH=%CD%\%RUNTIME%;%PATH%"

:run
node.exe scripts\launch.mjs %*
if errorlevel 1 goto failed
exit /b 0

:failed
echo 啟動未完成。請確認網路、資料夾寫入權限或上方提示後再開啟。
pause
exit /b 1
