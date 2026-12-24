#!/usr/bin/env bash
# Pack the server dub has built, with what it needs to run elsewhere, into one archive in dist/ beside its SHA-256.
set -euo pipefail
cd "$(dirname "$0")/.."
version="$(<packaging/version.txt)"
packages="${DUB_HOME:-$HOME/.dub}/packages"
folder=dist/headcount

rm -rf dist
mkdir -p "$folder"
case "$(uname -s)" in
  Linux)
    archive="headcount-$version-linux-x64.tar.gz"
    strip -o "$folder/headcount" bin/headcount
    cp packaging/headcount.service "$folder/"
    # Everything else is inside the program. What it still asks for must be on every system with this C library.
    needed="$(objdump -p bin/headcount | sed -n 's/^ *NEEDED *//p' | grep -vxE 'lib(c|m|dl|pthread|gcc_s)\.so\.[0-9]+|ld-linux-x86-64\.so\.2' || true)"
    if test -n "$needed"; then
      echo "The program asks for libraries a system may not have:" $needed >&2
      exit 1
    fi
    ;;
  MINGW* | MSYS*)
    archive="headcount-$version-windows-x64.zip"
    test -d "$packages" || packages="$(cygpath -u "$LOCALAPPDATA")/dub/packages"
    cp bin/headcount.exe third_party/openssl/build/bin/*.dll "$folder/"
    ;;
  *) echo "There is no archive for this system." >&2; exit 1 ;;
esac

# The licences: ours for the parts that bring none, then those of the D packages and libraries inside the program.
notices="$folder/notices.txt"
append() { printf '\n%s\n%s\n\n' "$(printf '=%.0s' {1..78})" "$1"; tr -d '\r' <"$2"; }
cp packaging/notices.txt "$notices"
for package in $(sed -n 's/^\t\t"\([^"]*\)": "\([^"]*\)".*/\1\/\2/p' dub.selections.json); do
  name="${package%%/*}"
  case "$name" in openssl-static | silly) continue ;; esac # Named by others, but no part of the program.
  test -d "$packages/$package/$name" || continue # Not used on this system.
  licence="$(find "$packages/$package/$name" -maxdepth 1 -iname 'LICENSE*' ! -name '*_DE*' | head -1)"
  if test -n "$licence"; then
    append "$name ${package##*/}" "$licence" >>"$notices"
  elif ! grep -q "^- $name:" packaging/notices.txt; then
    echo "$name has no licence file: say in packaging/notices.txt what it is used under." >&2
    exit 1
  fi
done
append "OpenSSL" third_party/openssl/LICENSE >>"$notices"
append "Zstandard" third_party/zstd/LICENSE >>"$notices"
append "zlib" third_party/zlib/LICENSE >>"$notices"

case "$archive" in
  *.zip) (cd dist && "$SYSTEMROOT/System32/tar.exe" -a -cf "$archive" headcount) ;;
  *) tar -C dist --owner=0 --group=0 -czf "dist/$archive" headcount ;;
esac
rm -r "$folder"
(cd dist && sha256sum --text "$archive" >"$archive.sha256" && cat "$archive.sha256")
