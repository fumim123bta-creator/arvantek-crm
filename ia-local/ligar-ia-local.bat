@echo off
rem Liga a IA local (LM Studio) quando o Windows inicia: servidor na porta 1234 + modelo qwen2.5-7b-instruct.
rem Chamado pelo atalho na pasta Inicializar do Windows. Pode rodar na mao tambem.
set LMS=%USERPROFILE%\.lmstudio\bin\lms.exe
if not exist "%LMS%" exit /b 1
rem espera ~40 s o Windows terminar de ligar (ping funciona mesmo sem janela)
"%SystemRoot%\System32\PING.EXE" -n 41 127.0.0.1 >nul
"%LMS%" server start --port 1234
"%LMS%" ps | findstr /i "qwen2.5-7b-instruct" >nul
if errorlevel 1 "%LMS%" load qwen2.5-7b-instruct --gpu max --context-length 8192 -y
exit /b 0
