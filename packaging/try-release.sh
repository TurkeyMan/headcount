#!/usr/bin/env bash
# Try release.sh on the archives in dist/ with a stand-in for GitHub. Nothing is published.
set -euo pipefail
cd "$(dirname "$0")/.."
version="$(<packaging/version.txt)"
place="$(mktemp -d)"
trap 'rm -rf "$place"' EXIT
mkdir "$place/bin"
cat >"$place/bin/gh" <<'GH'
#!/usr/bin/env bash
set -euo pipefail
if [ "$1" = api ]; then
  test "$*" = "api repos/some/where/releases --paginate --jq $5"
  if grep -qx "no answer" "$PLACE/releases"; then echo "no answer" >&2; exit 4; fi
  jq -r "$5" "$PLACE/releases"
else
  printf '%s\n' "$@" >"$PLACE/made"
fi
GH
chmod +x "$place/bin/gh"
export PLACE="$place" PATH="$place/bin:$PATH" GITHUB_REPOSITORY=some/where GITHUB_SHA=0123abcd

# What GitHub has, what release.sh is to end with, what it is to say, and whether it is to make a release.
try() {
  local what="$1" releases="$2" code="$3" says="$4" makes="$5" ended=0
  rm -f "$place/made"
  echo "$releases" >"$place/releases"
  packaging/release.sh >"$place/said" 2>&1 || ended=$?
  if test "$ended" -ne "$code" || ! grep -qF "$says" "$place/said" || test "$makes" != "$(test -e "$place/made" && echo yes || echo no)"; then
    echo "NOT $what: it ended with $ended and said:"
    cat "$place/said"
    exit 1
  fi
  echo "ok  $what"
}
release() { echo "{\"tag_name\": \"v$1\", \"draft\": $2}"; }
others="$(release "${version}0" false), $(release "0.$version" true)"

try "a new version is released" "[$others]" 0 ": OK" yes
diff "$place/made" <(printf '%s\n' release create "v$version" dist/* --repo some/where --target 0123abcd --title "Headcount $version" --generate-notes)
try "so is the first one" "[]" 0 ": OK" yes
try "a version that is released stays as it is" "[$others, $(release "$version" false)]" 0 "v$version is already released." no
try "also when there is a draft of it" "[$(release "$version" true), $(release "$version" false)]" 0 "v$version is already released." no
try "a draft in the way is an error that says what to do" "[$others, $(release "$version" true)]" 1 "Delete the draft at https://github.com/some/where/releases" no
try "nothing is released when GitHub does not answer" "no answer" 4 "no answer" no
