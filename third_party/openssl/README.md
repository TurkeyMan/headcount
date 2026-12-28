# OpenSSL in the released archives

Building Headcount for yourself needs nothing here. Linux and macOS builds link the system
OpenSSL, and on Windows the TLS package brings DLLs to link and run with.

What is released to others must not depend on their system, nor wait for that package to
update its DLLs. So CI builds the pinned long-term release for it: `build.sh` makes the
static libraries that go into the Linux program, and `build.cmd` the two DLLs that ship
beside the Windows one. SQLite, Zstandard and zlib have a `build.sh` for
the same reason.

To upgrade, change the three lines of `pin.txt`. Stay on a 3.x release: the D declarations
and the DLL names are those of OpenSSL 3.
