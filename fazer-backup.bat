@echo off
title Backup - Arvantek CRM
cd /d "%~dp0"

where git >nul 2>nul
if errorlevel 1 (
  echo  Git nao encontrado. Instale em https://git-scm.com e tente de novo.
  pause
  exit /b 1
)

git add -A
git diff --cached --quiet
if errorlevel 1 (
  git commit -q -m "Backup %date% %time:~0,5%"
  echo  Alteracoes salvas no historico local.
) else (
  echo  Nada mudou desde o ultimo backup.
)

git remote get-url origin >nul 2>nul
if errorlevel 1 (
  echo.
  echo  Ainda nao ha GitHub configurado - o backup ficou SO neste notebook.
  echo  Veja o passo a passo no LEIA-ME.md.
) else (
  git push -q origin main
  if errorlevel 1 ( echo  ERRO ao enviar para o GitHub. Verifique a internet/login. ) else ( echo  Backup enviado para o GitHub. )
)
echo.
pause
