#!/usr/bin/env bash
# Unpack the archive in dist/ into a new folder and run it as an installation would: with nothing else of ours there.
set -euo pipefail
cd "$(dirname "$0")/.."
version="$(<packaging/version.txt)"
place="$(mktemp -d)"
trap 'rm -rf "$place"' EXIT
case "$(uname -s)" in
  Linux) tar -C "$place" -xzf "dist/headcount-$version-linux-x64.tar.gz" ;;
  *) "$SYSTEMROOT/System32/tar.exe" -C "$(cygpath -w "$place")" -xf "dist/headcount-$version-windows-x64.zip" ;;
esac
cd "$place/headcount"

# It carries the pinned libraries, not the ones of the computer that built it.
source_version() { sed -n 's/^VERSION=//p' "$OLDPWD/third_party/$1/pin.txt"; }
./headcount version | tee version.txt
grep -qx "headcount $version" version.txt
grep -q "^OpenSSL $(source_version openssl) " version.txt
grep -qx "Zstandard $(source_version zstd)" version.txt
sqlite="$(source_version sqlite)" # 3XXYY00
grep -qx "SQLite $((sqlite / 1000000)).$((sqlite / 10000 % 100)).$((sqlite / 100 % 100))" version.txt

# It makes a company in its own folder, answers, and stops when it is asked to. The one after it can have the same port at once.
port=0
for _ in first second; do
  coproc server { env -u HARNESS_HOME HARNESS_SERVE_HOME="$PWD/home" timeout 60 ./headcount serve --attached --port "$port" 2>&1; }
  pid=$server_PID
  exec {from}<&"${server[0]}" {to}>&"${server[1]}"
  while read -r line <&"$from"; do
    echo "$line"
    if [[ "$line" =~ answering\ at\ (http://[0-9.]+:([0-9]+)) ]]; then break; fi
  done
  port="${BASH_REMATCH[2]}"
  curl -fsS "${BASH_REMATCH[1]}/api/auth/status"
  echo
  echo stop >&"$to"
  wait "$pid"
  exec {from}<&- {to}>&-
done
