#!/usr/bin/env bash
# Publish what is in dist/ as the release of the version in packaging/version.txt, unless it has one. A release is never replaced.
set -euo pipefail
cd "$(dirname "$0")/.."
tag="v$(<packaging/version.txt)"

found="$(gh api "repos/$GITHUB_REPOSITORY/releases" --paginate --jq ".[] | select(.tag_name == \"$tag\") | if .draft then \"draft\" else \"published\" end")"
if grep -qx published <<<"$found"; then
  echo "$tag is already released."
  exit 0
fi
# A release is a draft until all its files are there. One that stayed so may be half of it, or somebody's own: a person decides.
if test -n "$found"; then
  echo "::error::$tag is not released: a draft of it is in the way, probably from an attempt that was cut short. Delete the draft at https://github.com/$GITHUB_REPOSITORY/releases and run this job again."
  exit 1
fi
(cd dist && sha256sum --check *.sha256)
gh release create "$tag" dist/* --repo "$GITHUB_REPOSITORY" --target "$GITHUB_SHA" --title "Headcount ${tag#v}" --generate-notes
