#!/usr/bin/env bash
# Build the pinned zlib into build/lib/libz.a, for a program that must run where there is none.
source "$(dirname "$0")/../fetch.sh"
fetch
cd "zlib-$VERSION"
CFLAGS="-O2 -fPIC" ./configure --static >configure.log
make -s -j"$(nproc)" libz.a
cp libz.a ../lib/
cd ..
rm -r "zlib-$VERSION"
