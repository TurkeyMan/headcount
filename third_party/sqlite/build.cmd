@echo off
rem Download the pinned SQLite amalgamation and build it into build\sqlite3.lib with MSVC.
setlocal
set "VERSION=3550000"
set "URL=https://www.sqlite.org/2026/sqlite-amalgamation-%VERSION%.zip"
set "SHA256=c3408626159420e3096ff78825648787eb92e3e1250ecbae1ea096cfeb1fd782"
cd /d "%~dp0"
if exist build\sqlite3-%VERSION%.lib goto done
if not exist build mkdir build
cd build

if exist sqlite-amalgamation-%VERSION%\sqlite3.c goto compiler
"%SystemRoot%\System32\curl.exe" -fsSL -o sqlite.zip "%URL%" || goto failed
certutil -hashfile sqlite.zip SHA256 | findstr /i /x "%SHA256%" >nul
if errorlevel 1 (
  echo sqlite: downloaded archive does not match the pinned SHA-256 1>&2
  del sqlite.zip
  exit /b 1
)
"%SystemRoot%\System32\tar.exe" -xf sqlite.zip || goto failed
del sqlite.zip

:compiler
where cl >nul 2>nul && goto compile
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if not exist "%VSWHERE%" goto nomsvc
for /f "usebackq delims=" %%i in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VSDIR=%%i"
if not defined VSDIR goto nomsvc
call "%VSDIR%\VC\Auxiliary\Build\vcvars64.bat" >nul 2>nul

:compile
cl /nologo /c /O2 /MT /W0 @..\flags.rsp /Fosqlite3.obj sqlite-amalgamation-%VERSION%\sqlite3.c || goto failed
lib /nologo /out:sqlite3-%VERSION%.lib sqlite3.obj || goto failed
cd ..

:done
rem dub links the unversioned name; refresh it whenever the pinned version changes.
copy /y build\sqlite3-%VERSION%.lib build\sqlite3.lib >nul || exit /b 1
exit /b 0

:nomsvc
echo sqlite: MSVC build tools not found 1>&2
exit /b 1
:failed
echo sqlite: build failed 1>&2
exit /b 1
