/**
 * The memories Claude Code keeps for a project: Markdown files in `projects/<folder>/memory` of a profile,
 * indexed by `MEMORY.md`.
 *
 * They are a person's own notes, read only when that person asks. A folder or file that is a link, or that
 * another name also reaches, is refused, so that nothing outside the profile is read through it.
 */
module headcount.agent.projectnotes;

import std.algorithm : any, canFind, endsWith, sort, startsWith;
import std.array : array, replace;
import std.path : baseName, buildPath, filenameCmp;
import std.regex : ctRegex, matchFirst, replaceAll;
import std.string : indexOf, lineSplitter, strip, toLower;
import std.typecons : Nullable;

import headcount.agent.profile : canonical;
import headcount.company.types : fail, jsLength, jsSlice;

/// The most read of one profile's folder.
enum MAX_FILES = 200, MAX_FILE = 128 * 1024, MAX_TOTAL = 4 * 1024 * 1024;
private enum MAX_FOLDERS = 2000, MAX_KEY = 60, MAX_BODY = 32_768, MAX_SUMMARY = 160;

/// A memory as its file has it.
struct Note
{
    string file, key, summary, value;
    Nullable!string type;
}

/// A file that was left out, and why.
struct Skipped
{
    string file, reason;
}

struct Notes
{
    Note[] notes;
    Skipped[] skipped;
}

/// A project folder that holds memories.
struct NoteFolder
{
    string folder;
    long count;
}

private string oneLine(string s) => s.replaceAll(ctRegex!`\s+`, " ").strip;

/// The folder Claude Code keeps for a working directory: whatever is not a letter or a digit becomes a dash.
string folderName(string cwd)
{
    import std.ascii : isAlphaNum;
    import std.utf : byWchar;

    string name;
    foreach (wchar c; cwd.byWchar) name ~= c < 128 && isAlphaNum(cast(char) c) ? cast(char) c : '-';
    return name;
}

private bool isFolderName(string s) => !s.matchFirst(ctRegex!`^[A-Za-z0-9-]{1,255}$`).empty;

// A path that is what it says: nothing on the way to it is a link.
private bool direct(string parent, string name)
{
    const path = buildPath(parent, name), real_ = canonical(path);
    return real_.length && !filenameCmp(real_, path);
}

// The real folder of a profile's projects; null when it has none.
private string projectsOf(string profile)
{
    import std.file : exists, isDir;

    const home = canonical(profile);
    if (!home.length || !buildPath(home, "projects").exists) return null;
    if (!direct(home, "projects") || !buildPath(home, "projects").isDir) fail("The Claude projects directory is redirected outside its profile.");
    return buildPath(home, "projects");
}

private string notesDir(string projects, string folder)
{
    import std.file : exists, isDir;

    if (!isFolderName(folder)) fail("Choose a Claude project folder from the list.");
    const dir = buildPath(projects, folder, "memory");
    try return dir.exists && dir.isDir && direct(projects, buildPath(folder, "memory")) ? dir : null;
    catch (Exception) return null;
}

private string[] noteFiles(string dir)
{
    import std.file : dirEntries, SpanMode;
    import std.uni : icmp;

    string[] names;
    // Links are listed so that the preview can show them refused; they are not followed.
    foreach (e; dirEntries(dir, SpanMode.shallow, false))
    {
        const name = e.name.baseName;
        if ((e.isSymlink || e.isFile) && name.length > 3 && name.jsLength <= 203 && name.toLower.endsWith(".md") && !name.any!(c => c < 32) && name.toLower != "memory.md") names ~= name;
    }
    names.sort!((a, b) => icmp(a, b) < 0);
    return names;
}

/// How many names a file has: with more than one, a change of it is a change somewhere else too.
size_t namesOf(string path)
{
    version (Windows)
    {
        import core.sys.windows.windows;
        import std.utf : toUTF16z;

        auto handle = CreateFileW(path.toUTF16z, 0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, null, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, null);
        if (handle == INVALID_HANDLE_VALUE) return 0;
        scope (exit) CloseHandle(handle);
        BY_HANDLE_FILE_INFORMATION info;
        return GetFileInformationByHandle(handle, &info) ? info.nNumberOfLinks : 0;
    }
    else
    {
        import std.file : DirEntry;

        return DirEntry(path).statBuf.st_nlink;
    }
}

// Read one file of the folder; otherwise say why it is refused.
private string readNote(string dir, string name, out string refused)
{
    import std.conv : to;
    import std.file : DirEntry, read;
    import std.utf : validate;

    const path = buildPath(dir, name);
    try
    {
        auto e = DirEntry(path);
        if (e.isSymlink || !e.isFile) refused = "not a regular file";
        else if (e.size > MAX_FILE) refused = "larger than " ~ (MAX_FILE / 1024).to!string ~ " KiB";
        else if (!direct(dir, name)) refused = "outside the memory folder";
        else if (namesOf(path) != 1) refused = "hard-linked";
        if (refused.length) return null;
        auto text = cast(string) read(path, MAX_FILE).idup;
        validate(text);
        return (text.startsWith("\uFEFF") ? text["\uFEFF".length .. $] : text).replace("\r\n", "\n").replace("\r", "\n");
    }
    catch (Exception)
    {
        refused = "unreadable";
        return null;
    }
}

/// The `key: value` lines a text opens with, between `---` lines, one level deep (`metadata.type`), and in `rest` what follows them.
string[string] frontMatter(string text, out string rest)
{
    rest = text;
    if (!text.startsWith("---\n")) return null;
    const end = text.indexOf("\n---", 3);
    if (end < 0) return null;
    const after = text.indexOf('\n', end + 1);
    if (text[end + 4 .. after < 0 ? $ : after].strip.length) return null;
    string[string] fields;
    string parent;
    foreach (line; end > 4 ? text[4 .. end].lineSplitter.array : null)
    {
        auto m = line.matchFirst(ctRegex!`^(\s*)([A-Za-z_][\w-]*):[ \t]*(.*)$`);
        if (m.empty) continue;
        string value = m[3].strip;
        if (value.length > 1 && (value[0] == '"' || value[0] == '\'') && value[$ - 1] == value[0]) value = value[1 .. $ - 1];
        if (!m[1].length)
        {
            parent = m[2];
            if (value.length) fields[m[2]] = value;
        }
        else if (parent.length && value.length) fields[parent ~ "." ~ m[2]] = value;
    }
    rest = after < 0 ? "" : text[after + 1 .. $];
    return fields;
}

/// What `MEMORY.md` says of each file, by its name in lower case.
string[string] indexHooks(string text)
{
    import std.uri : decodeComponent;

    string[string] hooks;
    foreach (line; text.lineSplitter)
    {
        auto m = line.matchFirst(ctRegex!`^\s*[-*+]\s*\[([^\]]*)\]\(<?([^)>]+?)>?\)\s*(?:[—–:-]+\s*(.*))?$`);
        if (m.empty) continue;
        string file = m[2].strip;
        try file = decodeComponent(file);
        catch (Exception) {}
        if (file.startsWith("./")) file = file[2 .. $];
        if (file.canFind('/') || file.canFind('\\')) continue;
        hooks[file.toLower] = oneLine(m[3].length ? m[3] : m[1]);
    }
    return hooks;
}

/// Every memory of a project folder that can be taken in, and what was left out.
Notes readNotes(string profile, string folder)
{
    import std.conv : to;

    const projects = projectsOf(profile), dir = projects.length ? notesDir(projects, folder) : null;
    if (!dir.length) fail("That Claude project folder has no readable memory folder.");
    string refused;
    const index = readNote(dir, "MEMORY.md", refused);
    const hooks = refused.length ? null : indexHooks(index);
    size_t total = index.length;
    Notes found;
    bool[string] keys;
    foreach (i, file; noteFiles(dir))
    {
        void skip(string reason) { found.skipped ~= Skipped(file, reason); }
        if (i >= MAX_FILES)
        {
            skip("over the " ~ MAX_FILES.to!string ~ "-file limit");
            continue;
        }
        const text = readNote(dir, file, refused);
        if (refused.length)
        {
            skip(refused);
            continue;
        }
        total += text.length;
        if (total > MAX_TOTAL)
        {
            skip("over the total size limit");
            continue;
        }
        string rest;
        const fields = frontMatter(text, rest);
        const value = rest.strip;
        const key = oneLine(fields.get("name", file[0 .. $ - 3])).jsSlice(MAX_KEY).strip;
        if (!value.length) skip("empty body");
        else if (value.jsLength > MAX_BODY) skip("body over " ~ MAX_BODY.to!string ~ " characters");
        else if (!key.length) skip("no key");
        else if (key in keys) skip(`duplicate key "` ~ key ~ `"`);
        else
        {
            keys[key] = true;
            string summary = oneLine(fields.get("description", hooks.get(file.toLower, "")));
            if (summary.jsLength > MAX_SUMMARY) summary = summary.jsSlice(MAX_SUMMARY - 1).strip ~ "…";
            const type = oneLine(fields.get("type", fields.get("metadata.type", ""))).jsSlice(40);
            found.notes ~= Note(file, key, summary, value, type.length ? Nullable!string(type) : Nullable!string.init);
        }
    }
    return found;
}

/// The project folders of a profile that hold memories.
NoteFolder[] noteFolders(string profile)
{
    import std.file : dirEntries, SpanMode;

    const projects = projectsOf(profile);
    NoteFolder[] found;
    if (!projects.length) return found;
    size_t seen;
    foreach (e; dirEntries(projects, SpanMode.shallow, false))
    {
        const name = e.name.baseName;
        if (e.isSymlink || !e.isDir || !isFolderName(name)) continue;
        if (++seen > MAX_FOLDERS) break;
        // A folder may go while the listing is made.
        try
        {
            const dir = notesDir(projects, name);
            const count = dir.length ? noteFiles(dir).length : 0;
            if (count) found ~= NoteFolder(name, count);
        }
        catch (Exception) {}
    }
    return found;
}

/// The folder that holds the memories of a working directory; null when there is none. Claude Code cuts a long name and adds a suffix of its own.
string noteFolderFor(string profile, string cwd)
{
    import std.file : dirEntries, SpanMode;

    const name = folderName(cwd), projects = projectsOf(profile);
    if (!projects.length || !name.length) return null;
    if (name.length <= 200) return notesDir(projects, name).length ? name : null;
    const start = name[0 .. 200].toLower ~ "-";
    string[] match;
    foreach (e; dirEntries(projects, SpanMode.shallow, false))
        if (e.name.baseName.toLower.startsWith(start) && isFolderName(e.name.baseName)) match ~= e.name.baseName;
    return match.length == 1 && notesDir(projects, match[0]).length ? match[0] : null;
}

unittest
{
    import std.algorithm : map;
    import std.array : replicate;
    import std.exception : collectExceptionMsg;
    import std.file : exists, mkdirRecurse, rmdirRecurse, tempDir, write;
    import std.uuid : randomUUID;

    string rest;
    assert(frontMatter("---\nname: \"k\"\nmetadata:\n  type: user\n---\nBody\n", rest) == ["name": "k", "metadata.type": "user"] && rest == "Body\n");
    assert(frontMatter("Just text", rest) is null && rest == "Just text");
    assert(indexHooks("- [A](a.md) — hook a\n* [B](./b.md)\n- [C](../c.md) — escape\n") == ["a.md": "hook a", "b.md": "B"]);

    const root = buildPath(canonical(tempDir), "headcount-notes-" ~ randomUUID().toString[0 .. 8]);
    scope (exit) if (exists(root)) rmdirRecurse(root);
    const profile = buildPath(root, "profile"), cwd = buildPath(root, "repo"), folder = folderName(cwd), dir = buildPath(profile, "projects", folder, "memory");
    mkdirRecurse(dir);
    write(buildPath(dir, "MEMORY.md"), "# Index\n- [Deploy steps](deploy.md) — how to ship the site\n- [Plain](plain-note.md): a hook from the index\n");
    write(buildPath(dir, "deploy.md"), "---\nname: deploy-steps\ndescription: Ship with the release script\nmetadata:\n  type: project\n---\n\nRun `npm run release`.\n");
    write(buildPath(dir, "plain-note.md"), "No front matter here.\r\nSecond line.\r\n");
    write(buildPath(dir, "empty.md"), "---\nname: empty\n---\n\n");
    write(buildPath(dir, "extra.md"), "---\nname: deploy-steps\n---\nAnother body\n");
    write(buildPath(dir, "huge.md"), "x".replicate(MAX_FILE + 1));
    write(buildPath(dir, "notes.txt"), "not Markdown");
    write(buildPath(root, "secret.md"), "outside");
    version (Windows)
    {
        import core.sys.windows.windows : CreateHardLinkW;
        import std.utf : toUTF16z;

        assert(CreateHardLinkW(buildPath(dir, "linked.md").toUTF16z, buildPath(root, "secret.md").toUTF16z, null));
    }
    else
    {
        import core.sys.posix.unistd : link;
        import std.string : toStringz;

        assert(!link(buildPath(root, "secret.md").toStringz, buildPath(dir, "linked.md").toStringz));
    }

    auto found = readNotes(profile, folder);
    assert(found.notes == [Note("deploy.md", "deploy-steps", "Ship with the release script", "Run `npm run release`.", Nullable!string("project")),
        Note("plain-note.md", "plain-note", "a hook from the index", "No front matter here.\nSecond line.")]);
    assert(found.skipped == [Skipped("empty.md", "empty body"), Skipped("extra.md", `duplicate key "deploy-steps"`), Skipped("huge.md", "larger than 128 KiB"), Skipped("linked.md", "hard-linked")]);
    assert(noteFolders(profile) == [NoteFolder(folder, 6)] && noteFolderFor(profile, cwd) == folder && noteFolderFor(profile, buildPath(cwd, "missing")) is null);
    foreach (bad; ["..", "../outside"]) assert(collectExceptionMsg(readNotes(profile, bad)) == "Choose a Claude project folder from the list.");
    assert(collectExceptionMsg(readNotes(profile, "elsewhere")) == "That Claude project folder has no readable memory folder.");

    // A folder that is a link out of the profile is neither listed nor read.
    version (Posix)
    {
        import std.file : symlink;

        mkdirRecurse(buildPath(root, "escaped", "memory"));
        write(buildPath(root, "escaped", "memory", "leak.md"), "outside");
        symlink(buildPath(root, "escaped"), buildPath(profile, "projects", "escaped-project"));
        assert(collectExceptionMsg(readNotes(profile, "escaped-project")) == "That Claude project folder has no readable memory folder.");
        assert(noteFolders(profile).map!(f => f.folder).array == [folder]);
        symlink(buildPath(root, "secret.md"), buildPath(dir, "soft.md"));
        assert(readNotes(profile, folder).skipped[$ - 1] == Skipped("soft.md", "not a regular file"));
        mkdirRecurse(buildPath(root, "redirected"));
        symlink(buildPath(profile, "projects"), buildPath(root, "redirected", "projects"));
        assert(collectExceptionMsg(readNotes(buildPath(root, "redirected"), folder)) == "The Claude projects directory is redirected outside its profile.");
    }
}
