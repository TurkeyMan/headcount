/**
 * A folder that only the host's own account may reach: made that way, or looked through where it was there already.
 *
 * Shutting a folder does not reach everything in it. On Windows a file keeps the access that was given to it directly, and whoever
 * owns a file can always give themselves access again. Nor does it undo anything: what others could change before may have been
 * changed, and once the folder is shut nothing shows it. So the look comes first.
 */
module headcount.host.ownfolder;

// Tests come in between here: at a step, and with the path it is about.
version (unittest) package __gshared void delegate(string step, string path) meanwhile;

private void pause(string step, string path)
{
    version (unittest)
        if (meanwhile !is null) meanwhile(step, path);
}

/**
 * Make a folder if there is none, shut to others from the moment it is there. An empty one that others can reach is taken away and made
 * anew, for between looking at it and shutting it something could be put in. One with something in it cannot be taken away, and is left.
 * So is one of another account, and a link: who looks through the folder then refuses it.
 */
void makeOwnFolder(string path)
{
    import std.file : exists, FileException, isSymlink, rmdir;

    if (path.exists)
    {
        if (path.isSymlink) return;
        try checkOwner(path);
        catch (Exception) return;
        if (!openToOthers(path)) return;
        pause("replace", path);
        try rmdir(path);
        catch (FileException) {}
        pause("make", path);
    }
    version (Windows)
    {
        import std.utf : toUTF16z;

        PSECURITY_DESCRIPTOR described;
        const rules = "D:P(A;OICI;FA;;;" ~ ownAccount ~ ")";
        if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(rules.toUTF16z, 1, &described, null)) throw new Exception("cannot describe who may use " ~ path);
        scope (exit) LocalFree(described);
        SECURITY_ATTRIBUTES access = {SECURITY_ATTRIBUTES.sizeof, described, FALSE};
        if (!CreateDirectoryW(path.toUTF16z, &access))
        {
            if (GetLastError() != ERROR_ALREADY_EXISTS) throw new Exception("cannot make " ~ path);
            return;
        }
        // Said again as Windows' own tools say it: what is made in the folder then has its access marked as passed down, and follows the folder's.
        auto made = Access(path);
        if (SetNamedSecurityInfoW(cast(wchar*) path.toUTF16z, SE_OBJECT_TYPE.SE_FILE_OBJECT, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            null, null, made.entries, null) != 0) throw new Exception("cannot shut " ~ path);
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
    pause("owner", path);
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
 * another account or that is a link: nobody can tell then whether what is there is what the host put there. Throws too where it cannot
 * look. Changes nothing.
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
        if (changed) throw new Exception("other accounts can change " ~ at);
        if (!within) return;
        foreach (e; dirEntries(at, SpanMode.shallow, false).array)
        {
            pause("look", e.name);
            try
            {
                if (e.isSymlink) throw new Exception(e.name ~ " is a link");
                look(e.name, e.isDir);
            }
            catch (Exception problem)
            {
                // Git drops files as it packs. Only what is known to be gone needs no look.
                if (!gone(e.name)) throw problem;
            }
        }
    }

    look(folder, true);
    return found;
}

// Whether the system says there is nothing of this name. Any other answer, such as that it may not be asked, is no.
private bool gone(string path)
{
    version (Windows)
    {
        import std.utf : toUTF16z;

        if (GetFileAttributesW(path.toUTF16z) != INVALID_FILE_ATTRIBUTES) return false;
        const why = GetLastError();
        return why == ERROR_FILE_NOT_FOUND || why == ERROR_PATH_NOT_FOUND;
    }
    else
    {
        import core.stdc.errno : ENOENT, errno;
        import core.sys.posix.sys.stat : lstat, stat_t;
        import std.string : toStringz;

        stat_t found;
        return lstat(path.toStringz, &found) != 0 && errno == ENOENT;
    }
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
    import std.algorithm : canFind;
    import std.exception : collectExceptionMsg;
    import std.file : exists, mkdirRecurse, readText, remove, rmdir, tempDir, write;
    import std.path : buildPath;

    import std.process : environment;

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
    version (Windows)
        foreach (path; [inner, file])
        {
            const listed = run(["icacls", path]).output;
            assert(Access(path).entries.AceCount == 1 && listed.canFind(":(I)"), listed);
        }
    assert(collectExceptionMsg(makeOwnFolder(buildPath(root, "nowhere", "own"))).length);

    // An empty one that others can change is made anew. What comes into it before it is taken away keeps it as it was, and it is refused.
    // What comes into its place before the new one is made is refused too.
    const plain = buildPath(root, "plain"), put = buildPath(plain, "a.txt");
    void open()
    {
        mkdirRecurse(plain);
        version (Windows) assert(run(["icacls", plain, "/grant", "*S-1-5-32-545:(OI)(CI)M"]).status == 0);
        else
        {
            import std.file : setAttributes;

            setAttributes(plain, 511); // 0777
        }
    }

    scope (exit) meanwhile = null;
    open();
    assert(openToOthers(plain));
    makeOwnFolder(plain);
    assert(!openToOthers(plain) && readByOthers(plain) == []);
    // One that another account owns is not taken away, empty or not, so that it can be refused.
    rmdir(plain);
    open();
    meanwhile = (step, path) { if (step == "owner" && path == plain) throw new Exception("another's"); };
    makeOwnFolder(plain);
    assert(openToOthers(plain));
    meanwhile = null;
    version (Windows)
    {
        // Only an administrator can give a folder away, as the tests on GitHub do.
        if (run(["icacls", plain, "/setowner", "*S-1-5-19"]).status == 0)
        {
            foreach (_; 0 .. 2)
            {
                makeOwnFolder(plain);
                assert(openToOthers(plain) && collectExceptionMsg(readByOthers(plain)) == plain ~ " belongs to another account (S-1-5-19)");
            }
            assert(run(["icacls", plain, "/setowner", "*" ~ ownAccount]).status == 0);
        }
        else assert(environment.get("GITHUB_ACTIONS", null) is null);
    }
    foreach (when; ["replace", "make"])
    {
        rmdir(plain);
        open();
        meanwhile = (step, path) {
            if (step != when || path != plain) return;
            if (!plain.exists) open();
            write(put, "a");
        };
        makeOwnFolder(plain);
        meanwhile = null;
        foreach (_; 0 .. 2)
        {
            assert(openToOthers(plain) && collectExceptionMsg(readByOthers(plain)) == "other accounts can change " ~ plain, when);
            makeOwnFolder(plain);
        }
        assert(readText(put) == "a");
        remove(put);
    }

    // A file that goes as the folder is looked through needs no look. One that is there and cannot be looked at does.
    const passing = buildPath(inner, "passing"), dark = buildPath(inner, "dark");
    write(passing, "");
    meanwhile = (step, path) { if (step == "look" && path == passing) remove(path); };
    assert(readByOthers(own) == [] && !passing.exists);
    meanwhile = null;
    version (Windows)
    {
        // Another account's, and only the system may use it. Where it cannot be given away, its owner may read its attributes and nothing more.
        write(dark, "");
        const away = run(["icacls", dark, "/setowner", "*S-1-5-19"]).status == 0;
        const shown = run(["icacls", dark, "/inheritance:r", "/grant", away ? "*S-1-5-18:(F)" : "*S-1-3-4:(RA)"]);
        assert(shown.status == 0, shown.output);
        {
            // Without the privilege to read everything, which an administrator's shell can have on.
            HANDLE token;
            assert(ImpersonateSelf(SECURITY_IMPERSONATION_LEVEL.SecurityImpersonation));
            scope (exit) assert(RevertToSelf());
            assert(OpenThreadToken(GetCurrentThread(), TOKEN_ADJUST_PRIVILEGES, TRUE, &token));
            scope (exit) CloseHandle(token);
            assert(AdjustTokenPrivileges(token, TRUE, null, 0, null, null));
            const said = collectExceptionMsg(readByOthers(own));
            assert(said == "cannot read who may use " ~ dark ~ " (error 5)", "read all the same: " ~ said ~ " " ~ run(["icacls", dark]).output);
        }
        remove(dark);
    }
    else
    {
        import core.sys.posix.unistd : geteuid;
        import std.file : setAttributes;

        // The names in this folder can be read, and nothing else about what is in it. The system's own account can read everything.
        setAttributes(inner, 384); // 0600
        const said = collectExceptionMsg(readByOthers(own));
        setAttributes(inner, 493); // 0755
        assert(geteuid() == 0 || said.canFind(file), said);
    }
    assert(readByOthers(own) == []);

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

        // What another account owns is refused.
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
        import std.file : symlink;

        remove(link);
        symlink(buildPath(root, "nothing"), link);
        assert(collectExceptionMsg(readByOthers(own)) == link ~ " is a link");
    }
}
