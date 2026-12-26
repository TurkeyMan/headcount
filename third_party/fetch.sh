# Sourced by the build.sh of each library: read its pin.txt and go to its build folder.
set -euo pipefail
cd "$(dirname "$0")"
source ./pin.txt
mkdir -p build/lib
cd build

# Download the pinned archive, check it, and unpack it.
fetch() {
  local archive="${URL##*/}"
  curl -fsSL -o "$archive" "$URL"
  echo "$SHA256  $archive" | sha256sum --check --quiet
  case "$archive" in
    *.zip) unzip -q "$archive" ;;
    *) tar -xf "$archive" ;;
  esac
  rm "$archive"
}
