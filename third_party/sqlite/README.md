# SQLite on Windows

Linux and macOS builds link the system `libsqlite3`, which must include FTS5.

Windows has no system SQLite. Run `third_party\sqlite\build.cmd` once before the first
`dub build`. It downloads the pinned amalgamation from sqlite.org, checks its SHA-256, and
builds `build\sqlite3.lib` with MSVC and the options in `flags.rsp`. The `build` folder is
ignored by git, and the script does nothing once that version is built. CI runs it as its
own cached step.

To upgrade, change `VERSION`, `URL` and `SHA256` in `build.cmd` and run it again.
