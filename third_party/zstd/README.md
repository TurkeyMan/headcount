# Zstandard on Windows

Session records left untouched are kept compressed with Zstandard. Linux and macOS builds
link the system `libzstd`.

Windows has no system copy. Run `third_party\zstd\build.cmd` once before the first
`dub build`. It downloads the pinned release from GitHub, checks its SHA-256, and builds
`build\zstd.lib` with MSVC. The `build` folder is ignored by git, and the script does
nothing once that version is built. CI runs it as its own cached step.

To upgrade, change `VERSION` and `SHA256` in `build.cmd` and run it again.
