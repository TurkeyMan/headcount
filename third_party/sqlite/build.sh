#!/usr/bin/env bash
# Build the pinned SQLite into build/lib/libsqlite3.a, for a program that must run where there is none.
source "$(dirname "$0")/../fetch.sh"
fetch
cc -c -O2 -fPIC -w @../flags.rsp -o sqlite3.o "sqlite-amalgamation-$VERSION/sqlite3.c"
ar rcs lib/libsqlite3.a sqlite3.o
rm -r "sqlite-amalgamation-$VERSION" sqlite3.o
