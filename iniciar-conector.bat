@echo off
title Conector WhatsApp - Arvantek CRM
cd /d "%~dp0connector"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  Node.js nao encontrado. Instale a versao LTS em https://nodejs.org e tente de novo.
  echo.
  pause
  exit /b 1
)

if not exist "node_modules\baileys" (
  echo  Instalando os componentes pela primeira vez. Aguarde...
  call npm install --no-fund --no-audit
)

echo.
echo  ============================================================
echo   Conector WhatsApp do Arvantek CRM
echo   Deixe esta janela ABERTA (pode minimizar).
echo   Para desligar: feche a janela ou aperte Ctrl+C.
echo  ============================================================
echo.

:loop
node src\index.js
if %errorlevel%==2 (
  echo.
  echo  Falta configurar o arquivo connector\.env
  pause
  exit /b 2
)
echo.
echo  O conector parou. Religando em 10 segundos... (feche a janela para desligar de vez)
timeout /t 10 /nobreak >nul
goto loop
