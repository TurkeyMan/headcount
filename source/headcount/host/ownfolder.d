/**
 * A folder that only the host's own account may reach: made that way, or looked through where it was there already.
 *
 * Shutting a folder does not reach everything in it. On Windows a file keeps the access that was given to it directly, and whoever
 * owns a file can always give themselves access again. Nor does it undo anything: what others could change before may have been
 * changed, and once the folder is shut nothing shows it. So the look comes first.
 */
module headcount.host.ownfolder;

/// Make a folder if there is none, shut to others from the moment it is there.
void makeOwnFolder(string path)
{
    version (Windows)
    {
        import std.utf : toUTF16z;

        PSECURITY_DESCRIPTOR described;
        const rules = "D:P(A;OICI;FA;;;" ~ ownAccount ~ ")";
        if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(rules.toUTF16z, 1, &described, null)) throw new Exception("cannot describe who may use " ~ path);
        scope (exit) LocalFree(described);
        SECURITY_ATTRIBUTES access = {SECURITY_ATTRIBUTES.sizeof, described, FALSE};
        if (!CreateDirectoryW(path.toUTF16z, &access) && GetLastError() != ERROR_ALREADY_EXISTS) throw new Exception("cannot make " ~ path);
    }
    else
    {
        import core.stdc.errno : EEXIST, errno;
        import core.sys.posix.sys.stat : mkdir;
        import std.string : toStringz;

        if (mkdir(path.toStringz, 448) != 0 && errno != EEXIST) throw new Exception("cannot make " ~ path); // 0700
    }
}

/// Throw unless a file or folder belongs to the host's own account, or to the system or its administrators, who can reach everything anyway.
void checkOwner(string path)
{
    version (Windows)
    {
        auto access = Access(path);
        access.checkOwner();
    }
    else
    {
        import core.sys.posix.sys.stat : lstat, stat_t;
        import core.sys.posix.unistd : geteuid;
        import std.conv : to;
        import std.string : toStringz;

        stat_t found;
        if (lstat(path.toStringz, &found) != 0) throw new Exception("cannot read who owns " ~ path);
        if (found.st_uid != geteuid() && found.st_uid != 0) throw new Exception(path ~ " belongs to another account (" ~ found.st_uid.to!string ~ ")");
    }
}

/// Whether anyone but the host's own account, the system and its administrators is let into a folder.
bool openToOthers(string folder)
{
    version (Windows)
    {
        auto access = Access(folder);
        return access.others(false);
    }
    else
    {
        import std.file : getAttributes;

        return (getAttributes(folder) & 0x3f) != 0;
    }
}

/**
 * Look through a folder and return what in it others can read. Throws at the first thing that others can change, that belongs to
 * another account or that is a link: nobody can tell then whether what is there is what the host put there. Changes nothing.
 * A folder others can change with nothing in it yet is only named.
 */
string[] readByOthers(string folder)
{
    import std.array : array;
    import std.file : dirEntries, SpanMode;

    string[] found;
    // On POSIX nobody else gets past a folder that is shut, whatever the files in it say.
    version (Posix) const passable = openToOthers(folder);
    void look(string at, bool within)
    {
        bool changed;
        version (Windows)
        {
            auto access = Access(at);
            access.checkOwner();
            changed = access.others(true);
            if (!changed && access.others(false)) found ~= at;
        }
        else
        {
            import std.file : getAttributes;

            checkOwner(at);
            changed = passable && (getAttributes(at) & 0x12) != 0; // 0022
        }
        if (changed && at == folder && dirEntries(at, SpanMode.shallow).empty)
        {
            // Nothing is in it that could have been changed.
            found ~= at;
            return;
        }
        if (changed) throw new Exception("other accounts can change " ~ at);
        if (!within) return;
        foreach (e; dirEntries(at, SpanMode.shallow, false).array)
        {
            try
            {
                if (e.isSymlink) throw new Exception(e.name ~ " is a link");
                look(e.name, e.isDir);
            }
            catch (Exception problem)
            {
                // Git drops files as it packs.
                if (there(e.name)) throw problem;
            }
        }
    }

    look(folder, true);
    return found;
}

// Whether there is anything of this name, a link that leads nowhere included.
private bool there(string path)
{
    import std.file : getLinkAttributes;

    try getLinkAttributes(path);
    catch (Exception) return false;
    return true;
}

version (Windows)
{
    import core.sys.windows.accctrl : SE_OBJECT_TYPE;
    import core.sys.windows.aclapi : GetNamedSecurityInfoW, SetNamedSecurityInfoW;
    import core.sys.windows.windows;

    private extern (Windows) nothrow @nogc
    {
        BOOL ConvertSidToStringSidW(PSID sid, wchar** text);
        BOOL ConvertStringSecurityDescriptorToSecurityDescriptorW(const(wchar)* text, DWORD revision, PSECURITY_DESCRIPTOR* described, DWORD* size);
    }

    // An account's identifier as it is written: S-1-…
    private string identifier(PSID sid)
    {
        import std.conv : to;

        wchar* text;
        if (!ConvertSidToStringSidW(sid, &text)) throw new Exception("cannot read an account's identifier");
        scope (exit) LocalFree(text);
        return text.to!string;
    }

    // The account this process runs as.
    private string ownAccount()
    {
        static string known;
        if (known.length) return known;
        HANDLE token;
        if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) throw new Exception("cannot read this process's account");
        scope (exit) CloseHandle(token);
        // An identifier is at most 68 bytes, and stands after the structure that points at it.
        align(16) ubyte[256] room;
        DWORD size;
        if (!GetTokenInformation(token, TOKEN_INFORMATION_CLASS.TokenUser, room.ptr, room.length, &size)) throw new Exception("cannot read this process's account");
        return known = identifier((cast(TOKEN_USER*) room.ptr).User.Sid);
    }

    private bool trusted(string account) => account == ownAccount || account == "S-1-5-18" || account == "S-1-5-32-544";

    // Who owns a file or folder, and who may use it.
    private struct Access
    {
        string path;
        PSID owner;
        PACL entries;
        PSECURITY_DESCRIPTOR described;

        @disable this(this);

        this(string path)
        {
            import std.conv : to;
            import std.utf : toUTF16z;

            this.path = path;
            const status = GetNamedSecurityInfoW(cast(wchar*) path.toUTF16z, SE_OBJECT_TYPE.SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                &owner, null, &entries, null, &described);
            if (status != 0) throw new Exception("cannot read who may use " ~ path ~ " (error " ~ status.to!string ~ ")");
        }

        ~this()
        {
            if (described !is null) LocalFree(described);
        }

        void checkOwner()
        {
            const account = identifier(owner);
            if (!trusted(account)) throw new Exception(path ~ " belongs to another account (" ~ account ~ ")");
        }

        // Whether anyone else is let in, or with `change` whether they can do more than read. No list at all lets everyone do everything.
        bool others(bool change)
        {
            enum reading = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE | GENERIC_READ | GENERIC_EXECUTE;
            if (entries is null) return true;
            foreach (i; 0 .. entries.AceCount)
            {
                void* entry;
                if (!GetAce(entries, i, &entry)) return true;
                const head = cast(ACE_HEADER*) entry;
                if (head.AceType == ACCESS_DENIED_ACE_TYPE) continue;
                // One that is only passed on says nothing of this folder, and what is in it is looked at by itself.
                if (change && (head.AceFlags & INHERIT_ONLY_ACE)) continue;
                if (head.AceType != ACCESS_ALLOWED_ACE_TYPE) return true;
                auto allowed = cast(ACCESS_ALLOWED_ACE*) entry;
                if (trusted(identifier(cast(PSID) &allowed.SidStart))) continue;
                if (!change || (allowed.Mask & ~reading)) return true;
            }
            return false;
        }
    }

    /// Take away what others were given directly, so that what the folder around it says holds.
    void shutToOthers(string path)
    {
        import std.utf : toUTF16z;

        ACL none;
        const status = InitializeAcl(&none, ACL.sizeof, ACL_REVISION) ? SetNamedSecurityInfoW(cast(wchar*) path.toUTF16z, SE_OBJECT_TYPE.SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | UNPROTECTED_DACL_SECURITY_INFORMATION, null, null, &none, null) : GetLastError();
        if (status != 0 || openToOthers(path)) throw new Exception("others still have access to " ~ path);
    }
}

unittest
{
    import std.exception : collectExceptionMsg;
    import std.file : exists, mkdirRecurse, readText, tempDir, write;
    import std.path : buildPath;

    import headcount.agent.profile : canonical;
    import headcount.company.homecleanup : removeTreeWithin;
    import headcount.process : run;

    const temp = canonical(tempDir), root = buildPath(temp, "headcount-ownfolder-test");
    removeTreeWithin(root, temp);
    scope (exit) removeTreeWithin(root, temp);
    mkdirRecurse(root);
    // A new folder is shut as it is made, and one that is there is left as it was.
    const own = buildPath(root, "own"), inner = buildPath(own, "a", "b"), file = buildPath(inner, "c.txt");
    makeOwnFolder(own);
    assert(!openToOthers(own));
    version (Windows) assert(Access(own).entries.AceCount == 1);
    mkdirRecurse(inner);
    write(file, "kept");
    makeOwnFolder(own);
    assert(readByOthers(own) == [] && readText(file) == "kept");
    assert(collectExceptionMsg(makeOwnFolder(buildPath(root, "nowhere", "own"))).length);

    // Nothing can have been changed in one that is empty.
    const plain = buildPath(root, "plain");
    mkdirRecurse(plain);
    version (Windows) assert(run(["icacls", plain, "/grant", "*S-1-5-32-545:(OI)(CI)M"]).status == 0);
    else
    {
        import std.file : setAttributes;

        setAttributes(plain, 511); // 0777
    }
    assert(readByOthers(plain) == [plain]);
    write(buildPath(plain, "a.txt"), "a");
    assert(collectExceptionMsg(readByOthers(plain)) == "other accounts can change " ~ plain);

    // What others were let into directly stays open to them when the folder around it is shut. It is found, and can be shut.
    version (Windows)
    {
        string icacls(string path, string[] args...)
        {
            auto ran = run(["icacls", path] ~ args);
            assert(ran.status == 0, ran.output);
            return ran.output;
        }

        const middle = buildPath(own, "a");
        icacls(middle, "/grant", "*S-1-5-32-545:(OI)(CI)RX");
        icacls(file, "/inheritance:d");
        assert(!openToOthers(own) && readByOthers(own) == [middle, inner, file]);
        foreach (path; [middle, inner, file]) shutToOthers(path);
        foreach (path; [own, middle, inner, file]) assert(Access(path).entries.AceCount == 1);
        assert(readByOthers(own) == [] && readText(file) == "kept");

        // Where they could change something it is refused, and left as it is: what gives it away is not lost.
        foreach (right; ["W", "D", "WDAC", "M", "F"])
        {
            icacls(file, "/grant", "*S-1-5-32-545:(" ~ right ~ ")");
            foreach (_; 0 .. 2) assert(collectExceptionMsg(readByOthers(own)) == "other accounts can change " ~ file, right);
            icacls(file, "/reset");
        }
        assert(readByOthers(own) == []);

        // What another account owns is refused. Only an administrator can give a file away, as the tests on GitHub do.
        import std.process : environment;

        const given = run(["icacls", file, "/setowner", "*S-1-5-19"]).status == 0;
        assert(given || environment.get("GITHUB_ACTIONS", null) is null);
        if (given)
        {
            assert(collectExceptionMsg(readByOthers(own)) == file ~ " belongs to another account (S-1-5-19)");
            assert(collectExceptionMsg(checkOwner(file)).length && file.exists);
            icacls(file, "/setowner", "*" ~ ownAccount);
            assert(readByOthers(own) == []);
        }
    }

    else
    {
        import std.file : setAttributes;

        // The files of a folder that is shut may say what they like. Of one that is open they must not let others change anything.
        setAttributes(file, 438); // 0666
        assert(readByOthers(own) == []);
        setAttributes(own, 493); // 0755
        assert(openToOthers(own) && collectExceptionMsg(readByOthers(own)) == "other accounts can change " ~ file);
        foreach (path; [buildPath(own, "a"), inner]) setAttributes(path, 493);
        setAttributes(file, 420); // 0644
        assert(readByOthers(own) == []);
        setAttributes(own, 448);
    }

    // A link is refused, wherever it leads.
    const link = buildPath(inner, "link"), outside = buildPath(root, "outside");
    mkdirRecurse(outside);
    version (Windows) assert(run(["cmd", "/c", "mklink", "/J", link, outside]).status == 0);
    else
    {
        import std.file : symlink;

        symlink(outside, link);
    }
    assert(collectExceptionMsg(readByOthers(own)) == link ~ " is a link");
    version (Posix)
    {
        import std.file : remove, symlink;

        remove(link);
        symlink(buildPath(root, "nothing"), link);
        assert(collectExceptionMsg(readByOthers(own)) == link ~ " is a link");
    }
}
