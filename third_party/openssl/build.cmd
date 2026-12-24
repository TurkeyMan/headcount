@echo off
rem Download the pinned OpenSSL and build its two DLLs into build\bin with MSVC and Perl.
setlocal
cd /d "%~dp0"
for /f "tokens=1,* delims==" %%a in (pin.txt) do set "%%a=%%b"
if exist build\bin\libssl-3-x64.dll exit /b 0
if not exist build mkdir build
cd build

"%SystemRoot%\System32\curl.exe" -fsSL -o openssl.tar.gz "%URL%" || goto failed
certutil -hashfile openssl.tar.gz SHA256 | findstr /i /x "%SHA256%" >nul
if errorlevel 1 (
  echo openssl: downloaded archive does not match the pinned SHA-256 1>&2
  del openssl.tar.gz
  exit /b 1
)
"%SystemRoot%\System32\tar.exe" -xf openssl.tar.gz || goto failed
del openssl.tar.gz

where perl >nul 2>nul || goto noperl
where cl >nul 2>nul && goto compile
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if not exist "%VSWHERE%" goto nomsvc
for /f "usebackq delims=" %%i in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VSDIR=%%i"
if not defined VSDIR goto nomsvc
call "%VSDIR%\VC\Auxiliary\Build\vcvars64.bat" >nul 2>nul

:compile
cd openssl-%VERSION%
rem Its assembly would need an assembler that MSVC does not have.
perl Configure VC-WIN64A no-asm no-module no-apps no-tests no-docs --prefix="%CD%\out" --openssldir="%ProgramFiles%\Common Files\SSL" >configure.log || goto failed
nmake /nologo /s build_libs >make.log || goto failed
cd ..
if not exist bin mkdir bin
copy /y openssl-%VERSION%\libcrypto-3-x64.dll bin >nul || goto failed
copy /y openssl-%VERSION%\libssl-3-x64.dll bin >nul || goto failed
rmdir /s /q openssl-%VERSION%
exit /b 0

:noperl
echo openssl: perl not found 1>&2
exit /b 1
:nomsvc
echo openssl: MSVC build tools not found 1>&2
exit /b 1
:failed
echo openssl: build failed 1>&2
exit /b 1
