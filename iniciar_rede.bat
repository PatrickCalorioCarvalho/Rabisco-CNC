@echo off
rem Abre o Rabisco CNC para outros computadores da rede (com senha).
cd /d "%~dp0"
set /p CNC_PASSWORD=Defina uma senha para acessar de outro PC:
if "%CNC_PASSWORD%"=="" (echo Senha obrigatoria. & pause & exit /b 1)
echo.
echo Acesse de outro computador:  http://IP-DESTE-PC:8000   (usuario: qualquer, senha: a definida)
echo Se nao abrir, libere a porta 8000 no Firewall do Windows.
echo.
.venv\Scripts\python.exe server.py --host 0.0.0.0
pause
