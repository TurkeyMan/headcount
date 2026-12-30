#!/usr/bin/env bash
# Build the pinned Zstandard into build/lib/libzstd.a, for a program that must run where there is none.
source "$(dirname "$0")/../fetch.sh"
fetch
make -s -j"$(nproc)" -C "zstd-$VERSION/lib" libzstd.a CFLAGS="-O2 -fPIC"
cp "zstd-$VERSION/lib/libzstd.a" lib/
rm -r "zstd-$VERSION"
