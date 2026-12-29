/// What tells the machine a server runs on from any other.
module headcount.machine;

/**
 * The ID the operating system keeps for this installation of itself; empty when it keeps none that can be read.
 * A server uses it only to tell whether its files are still on the machine they were made on.
 */
string machineId()
{
    version (Windows)
    {
        import core.sys.windows.windows;
        import std.utf : toUTF8;

        enum WHOLE_REGISTRY = 0x0100; // KEY_WOW64_64KEY: the same key whatever the program was built for
        HKEY key;
        if (RegOpenKeyExW(HKEY_LOCAL_MACHINE, `SOFTWARE\Microsoft\Cryptography`w.ptr, 0, KEY_QUERY_VALUE | WHOLE_REGISTRY, &key) != 0) return null;
        scope (exit) RegCloseKey(key);
        wchar[128] text;
        DWORD kind, size = text.sizeof;
        if (RegQueryValueExW(key, "MachineGuid"w.ptr, null, &kind, cast(ubyte*) text.ptr, &size) != 0 || kind != REG_SZ) return null;
        auto value = text[0 .. size / wchar.sizeof];
        while (value.length && value[$ - 1] == 0) value = value[0 .. $ - 1];
        return value.toUTF8;
    }
    else version (linux)
    {
        import std.file : readText;
        import std.string : strip;

        foreach (path; ["/etc/machine-id", "/var/lib/dbus/machine-id"])
        {
            try
            {
                const id = readText(path).strip;
                if (id.length) return id;
            }
            catch (Exception)
            {
            }
        }
        return null;
    }
    else return null;
}

unittest
{
    assert(machineId() == machineId());
    // Windows gives every installation one, written as a GUID.
    version (Windows) assert(machineId().length == 36, machineId());
}
