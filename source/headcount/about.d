/// Which Headcount this program is, and which libraries it runs with.
module headcount.about;

import std.string : fromStringz, strip;

/// The version in `packaging/version.txt` when this program was built.
enum VERSION = import("version.txt").strip;

private extern (C) nothrow @nogc
{
    const(char)* ZSTD_versionString();
    const(char)* OpenSSL_version(int part);
}

/// The version, then each library in use with its own: a program can find others on this computer than it was built with.
string about()
{
    import d2sqlite3 : versionString;

    return "headcount " ~ VERSION ~ "\nSQLite " ~ versionString ~ "\nZstandard " ~ ZSTD_versionString().fromStringz.idup
        ~ "\n" ~ OpenSSL_version(0).fromStringz.idup;
}

unittest
{
    import std.algorithm : all, startsWith;
    import std.ascii : isDigit;
    import std.string : splitLines;

    const lines = about().splitLines;
    assert(lines.length == 4 && lines[0] == "headcount " ~ VERSION && VERSION[0].isDigit);
    static immutable names = ["headcount ", "SQLite ", "Zstandard ", "OpenSSL "];
    foreach (i, name; names) assert(lines[i].startsWith(name) && lines[i][name.length].isDigit, lines[i]);
}
