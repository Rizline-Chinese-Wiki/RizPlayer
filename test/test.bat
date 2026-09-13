@echo off

setlocal
chcp 65001 >nul

cd /d "%~dp0.."
for %%I in ("%~dp0..") do set "ROOT=%%~fI"

set "PORT=8765"
set "NOOPEN="
set "EXITCODE=0"

:parse_args
if "%~1"=="" goto args_done
if /i "%~1"=="-n" goto arg_noopen
if /i "%~1"=="--no-open" goto arg_noopen
if /i "%~1"=="-h" goto usage
if /i "%~1"=="--help" goto usage
set "PORT=%~1"
shift
goto parse_args

:arg_noopen
set "NOOPEN=--no-open"
shift
goto parse_args

:args_done
echo.
echo   RizPlayer 测试服务器
echo   ------------------------------------------------
echo   目录: %ROOT%
echo   端口: %PORT%
echo.

where node >nul 2>nul
if errorlevel 1 goto try_php
echo   [启动方式] Node ^(serve.js^)
echo.
node "%ROOT%\test\serve.js" %PORT% %NOOPEN%
set "EXITCODE=%ERRORLEVEL%"
goto done

:try_php
where php >nul 2>nul
if errorlevel 1 goto try_python
echo   [启动方式] PHP 内置服务器
echo   [注意] PHP 的服务器不发送 no-store，改完代码请用 Ctrl+F5 强制刷新
echo.
if defined NOOPEN goto php_run
start "" "http://127.0.0.1:%PORT%/test/test.html"
:php_run
php -S 127.0.0.1:%PORT% -t "%ROOT%"
set "EXITCODE=%ERRORLEVEL%"
goto done

:try_python
set "PYCMD="
where py >nul 2>nul
if not errorlevel 1 set "PYCMD=py -3"
if defined PYCMD goto python_run
where python >nul 2>nul
if errorlevel 1 goto no_runtime
set "PYCMD=python"

:python_run
echo   [启动方式] Python http.server
echo   [注意] Python 的服务器不发送 no-store，改完代码请用 Ctrl+F5 强制刷新
echo.
if defined NOOPEN goto python_start
start "" "http://127.0.0.1:%PORT%/test/test.html"
:python_start
%PYCMD% -m http.server %PORT% --bind 127.0.0.1 --directory "%ROOT%"
set "EXITCODE=%ERRORLEVEL%"
goto done

:no_runtime
echo   [错误] 没有找到 Node、PHP 或 Python 中的任何一个。
echo.
echo   请任选其一安装后重试：
echo     Node.js   https://nodejs.org/       ^(推荐，功能最全^)
echo     Python    https://www.python.org/   ^(安装时勾选 Add to PATH^)
echo.
echo   或者手动用任意静态服务器把本目录当作根目录启动，然后访问
echo     http://127.0.0.1:%PORT%/test/test.html
echo.
set "EXITCODE=1"
goto done

:usage
echo.
echo   RizPlayer 本地测试启动器
echo.
echo   用法: test.bat [端口] [--no-open]
echo.
echo     端口        默认 8765
echo     --no-open   只起服务器，不自动打开浏览器
echo     --help      显示本帮助
echo.
goto done

:done
if "%EXITCODE%"=="0" goto the_end
echo.
echo   服务器退出，代码 %EXITCODE%
echo.
pause

:the_end
endlocal
