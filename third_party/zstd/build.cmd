@echo off
rem Download the pinned Zstandard release and build it into build\zstd.lib with MSVC.
setlocal
set "VERSION=1.5.7"
set "URL=https://github.com/facebook/zstd/releases/download/v%VERSION%/zstd-%VERSION%.tar.gz"
set "SHA256=eb33e51f49a15e023950cd7825ca74a4a2b43db8354825ac24fc1b7ee09e6fa3"
cd /d "%~dp0"
if exist build\zstd-%VERSION%.lib goto done
if not exist build mkdir build
cd build

if exist zstd-%VERSION%\lib\zstd.h goto compiler
"%SystemRoot%\System32\curl.exe" -fsSL -o zstd.tar.gz "%URL%" || goto failed
certutil -hashfile zstd.tar.gz SHA256 | findstr /i /x "%SHA256%" >nul
if errorlevel 1 (
  echo zstd: downloaded archive does not match the pinned SHA-256 1>&2
  del zstd.tar.gz
  exit /b 1
)
rem Only the library is needed; the archive's tests hold links that tar cannot make on Windows.
"%SystemRoot%\System32\tar.exe" -xf zstd.tar.gz zstd-%VERSION%/lib || goto failed
del zstd.tar.gz

:compiler
where cl >nul 2>nul && goto compile
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if not exist "%VSWHERE%" goto nomsvc
for /f "usebackq delims=" %%i in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VSDIR=%%i"
if not defined VSDIR goto nomsvc
call "%VSDIR%\VC\Auxiliary\Build\vcvars64.bat" >nul 2>nul

:compile
if exist obj rmdir /s /q obj
mkdir obj
cl /nologo /c /O2 /MT /W0 /Foobj\ zstd-%VERSION%\lib\common\*.c zstd-%VERSION%\lib\compress\*.c zstd-%VERSION%\lib\decompress\*.c >nul || goto failed
lib /nologo /out:zstd-%VERSION%.lib obj\*.obj || goto failed
rmdir /s /q obj
cd ..

:done
rem dub links the unversioned name; refresh it whenever the pinned version changes.
copy /y build\zstd-%VERSION%.lib build\zstd.lib >nul || exit /b 1
exit /b 0

:nomsvc
echo zstd: MSVC build tools not found 1>&2
exit /b 1
:failed
echo zstd: build failed 1>&2
exit /b 1
