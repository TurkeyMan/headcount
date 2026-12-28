#!/usr/bin/env bash
# Build the pinned OpenSSL into build/lib/libssl.a and libcrypto.a, for a program that must run where there is none.
source "$(dirname "$0")/../fetch.sh"
fetch
prefix="$PWD"
cd "openssl-$VERSION"
./Configure linux-x86_64 no-shared no-module no-apps no-tests no-docs \
  --prefix="$prefix" --libdir=lib --openssldir=/etc/ssl >configure.log
make -s -j"$(nproc)" build_libs >make.log
make -s install_dev >install.log
cd ..
rm -r "openssl-$VERSION"
