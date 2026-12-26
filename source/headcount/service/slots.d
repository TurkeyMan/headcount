/**
 * The versions an installation keeps of the server, and which of them runs.
 *
 * Below the folder the service was installed in lie `versions/1` and `versions/2`, each with a whole server:
 * the program and all it needs beside it. One of them is known to be good. An update goes into the other, and
 * is tried: once it has answered for a while it is the good one, and when it keeps failing it is given up and
 * the good one runs again. The databases as they were before it was tried are kept until then, in case the good
 * one cannot run on what the update made of them.
 *
 * The program in the installation's own folder is only the service. No update touches it, so that one cut short
 * can never leave an installation that does not start.
 *
 * Two processes share this. The service writes `service.state`; the server, or `headcount update`, unpacks an
 * update and then names its slot in `service.next`. Each file is replaced whole.
 */
module headcount.service.slots;

import std.conv : to;
import std.file : exists;
import std.path : buildPath;

import headcount.company.types : fail;

/// The server's program, as it is called in every version's folder.
version (Windows) enum PROGRAM = "headcount.exe";
else enum PROGRAM = "headcount";

/// How often an update may fail before it is given up.
enum MOST_FAILURES = 3;

/// Which slot to run next.
struct Launch
{
    int slot;
    bool trial; /// it holds an update that has yet to prove itself
    int gaveUp; /// the slot of the update that was given up just now; zero when none was
    bool returning; /// it is the good one after an update was given up, and has not proved itself since
}

final class Slots
{
    immutable string root;
    int good; /// the slot known to work; zero before the first run
    int trying; /// the slot being tried; zero when none is
    int failures; /// how often it has failed, or the good one since it was given up
    string copies; /// where the databases are as they were before that update; null when there is none to undo
    string rejected; /// the version last given up, until another is tried

    this(string root)
    {
        this.root = root;
        load();
    }

    string folder(int slot) const => buildPath(root, "versions", slot.to!string);
    string program(int slot) const => buildPath(folder(slot), PROGRAM);
    /// Where an update is unpacked before it is put in its slot.
    string workspace() const => buildPath(root, "versions", "unpacking");
    private string statePath() const => buildPath(root, "service.state");
    private string nextPath() const => buildPath(root, "service.next");
    private string versionPath(int slot) const => buildPath(root, "versions", slot.to!string ~ ".version");

    /// Read again what the service last wrote.
    void load()
    {
        import std.string : lineSplitter, indexOf;

        good = trying = failures = 0;
        rejected = copies = null;
        foreach (line; readOr(statePath).lineSplitter)
        {
            const at = line.indexOf('=');
            if (at < 0) continue;
            const value = line[at + 1 .. $];
            switch (line[0 .. at])
            {
            case "good": good = slotIn(value); break;
            case "trying": trying = slotIn(value); break;
            case "failures": failures = value.length == 1 && value[0] >= '0' && value[0] <= '9' ? value[0] - '0' : 0; break;
            case "rejected": rejected = value.length ? value : null; break;
            case "copies": copies = value.length ? value : null; break;
            default: break;
            }
        }
    }

    private void save()
    {
        replace(statePath, "good=" ~ good.to!string ~ "\ntrying=" ~ trying.to!string ~ "\nfailures=" ~ failures.to!string ~ "\nrejected=" ~ rejected ~ "\ncopies=" ~ copies ~ "\n");
    }

    /// The version in a slot; null when there is none.
    string versionOf(int slot) const
    {
        import std.string : strip;

        const said = slot && program(slot).exists ? readOr(versionPath(slot)).strip : null;
        return said.length ? said : null;
    }

    /// The slot that waits to be run instead of the good one; zero when none does.
    int waiting() const
    {
        import std.string : strip;

        const slot = slotIn(readOr(nextPath).strip);
        return slot != good && program(slot).exists ? slot : 0;
    }

    /// Whether the good one has failed on what an update that was given up left behind. Until that is settled there is no other update.
    bool troubled() const => !trying && copies.length && failures;

    /// Whether the databases are to be put back before any server is started. It stays so, also for the next service, until that is done.
    bool restoring() const => troubled && failures >= MOST_FAILURES;

    /// The slot an update goes into.
    int other() const => good == 1 ? 2 : 1;

    // ── the service's part ──

    /// Before the first run: what the service was installed with becomes the first version. `files` are named from the root.
    void install(const string[] files, string version_)
    {
        import std.file : mkdirRecurse;

        if (good) return;
        // A state that was lost leaves the versions, and either will do.
        foreach (slot; [1, 2])
            if (versionOf(slot).length)
            {
                good = slot;
                return save();
            }
        clear(folder(1));
        mkdirRecurse(folder(1));
        foreach (file; files) copyInto(buildPath(root, file), buildPath(folder(1), file));
        replace(versionPath(1), version_ ~ "\n");
        good = 1;
        save();
    }

    /// What to run now. An update that has failed too often is given up here.
    Launch next()
    {
        const slot = troubled ? 0 : waiting();
        if (slot && (slot != trying || failures < MOST_FAILURES))
        {
            if (slot != trying)
            {
                trying = slot;
                failures = 0;
                rejected = copies = null;
                save();
            }
            return Launch(slot, true);
        }
        // An ordinary start writes nothing.
        if (slot || trying) giveUp();
        Launch launch = {slot: good, gaveUp: slot, returning: copies.length != 0};
        return launch;
    }

    /// Have the update that is being tried not run again.
    void giveUp()
    {
        rejected = versionOf(trying);
        settle();
    }

    /// The databases were copied to this folder, before the version to be tried is first run.
    void copied(string folder)
    {
        copies = folder;
        save();
    }

    /// A version has answered for long enough: it is the good one from now on, and nothing is left to undo.
    void accept(int slot)
    {
        if (slot != good)
        {
            good = slot;
            copies = null;
            return settle();
        }
        // It was the good one already, and another update may be waiting by now.
        if (!copies.length) return;
        copies = null;
        failures = 0;
        save();
    }

    /// The version being tried came to a bad end, or the good one after it.
    void failed()
    {
        failures++;
        save();
    }

    /// The databases are as they were before the update, and the good one may start.
    void restored()
    {
        failures = 0;
        copies = null;
        save();
    }

    private void settle()
    {
        import std.file : remove;

        trying = failures = 0;
        if (nextPath.exists) remove(nextPath);
        save();
    }

    // ── the server's part ──

    /// Refuse when an update cannot be put in place now.
    void mayUpdate()
    {
        load();
        if (!good) fail("This installation has not been run by its service yet, so there is nothing to update.");
        if (trying) fail("Version " ~ versionOf(trying) ~ " is still being tried. Wait until it is accepted or given up.");
        if (troubled) fail("Version " ~ versionOf(good) ~ " does not run on what the last update left. Wait until it does, or the databases are put back.");
    }

    /// Put the folder of a new version in place, to be tried when the server next starts. Returns its slot.
    int stage(string unpacked, string version_)
    {
        import std.file : rename;

        mayUpdate();
        const slot = other;
        cancel();
        clear(folder(slot));
        rename(unpacked, folder(slot));
        replace(versionPath(slot), version_ ~ "\n");
        replace(nextPath, slot.to!string ~ "\n");
        return slot;
    }

    /// The version that worked before the good one; null when it is no longer there.
    string before() const
    {
        const version_ = versionOf(other);
        return version_ == rejected ? null : version_;
    }

    /// Go back to the version before this one when the server next starts. It is tried like any other.
    string goBack()
    {
        mayUpdate();
        if (!before.length) fail("There is no earlier version to go back to.");
        replace(nextPath, other.to!string ~ "\n");
        return before;
    }

    /// Forget an update that has not been started yet.
    void cancel()
    {
        import std.file : remove;

        mayUpdate();
        if (nextPath.exists) remove(nextPath);
    }
}

private int slotIn(const(char)[] text) => text == "1" ? 1 : text == "2" ? 2 : 0;

private string readOr(string path)
{
    import std.file : read;

    try return path.exists ? cast(string) read(path) : null;
    catch (Exception) return null;
}

/// Write a file so that whoever reads it finds the old text or the new, also after a power cut.
package void replace(string path, string text)
{
    import std.file : rename;
    import std.stdio : File;

    const fresh = path ~ ".new";
    {
        auto file = File(fresh, "wb");
        file.rawWrite(text);
        file.flush();
        file.sync();
    }
    rename(fresh, path);
}

/// Remove a folder and all in it, if it is there.
void clear(string folder)
{
    import std.file : rmdirRecurse;

    if (folder.exists) rmdirRecurse(folder);
}

/// Copy a file, or a folder and all in it, with leave to run what may be run.
void copyInto(string from, string to)
{
    import std.file : copy, dirEntries, isDir, mkdirRecurse, PreserveAttributes, SpanMode;
    import std.path : baseName;

    if (!from.isDir) return copy(from, to, PreserveAttributes.yes);
    mkdirRecurse(to);
    foreach (entry; dirEntries(from, SpanMode.shallow)) copyInto(entry.name, buildPath(to, entry.name.baseName));
}

version (unittest)
{
    /// An empty folder for a test, removed by the caller.
    string testFolder(string name)
    {
        import std.file : mkdirRecurse, tempDir;
        import std.uuid : randomUUID;

        const folder = buildPath(tempDir, "headcount-" ~ name ~ "-" ~ randomUUID().toString);
        mkdirRecurse(folder);
        return folder;
    }
}

unittest
{
    import std.exception : collectExceptionMsg;
    import std.file : mkdirRecurse, readText, remove, write;

    const root = testFolder("slots");
    scope (exit) clear(root);
    write(buildPath(root, PROGRAM), "one");
    write(buildPath(root, "a.dll"), "library");

    // What it was installed with is the first version.
    auto slots = new Slots(root);
    assert(collectExceptionMsg(slots.mayUpdate()) == "This installation has not been run by its service yet, so there is nothing to update.");
    slots.install([PROGRAM, "a.dll"], "0.1.0");
    assert(slots.next == Launch(1) && slots.versionOf(1) == "0.1.0" && readText(slots.program(1)) == "one" && readText(buildPath(slots.folder(1), "a.dll")) == "library");

    // The server has its own view of the same files.
    auto server = new Slots(root);
    assert(collectExceptionMsg(server.goBack()) == "There is no earlier version to go back to.");
    void unpack(string text)
    {
        clear(server.workspace);
        mkdirRecurse(server.workspace);
        write(buildPath(server.workspace, PROGRAM), text);
    }

    // An update waits for the next start, and until then another may take its place or it may be forgotten.
    unpack("two");
    assert(server.stage(server.workspace, "0.2.0") == 2 && server.waiting == 2 && server.versionOf(2) == "0.2.0");
    unpack("three");
    assert(server.stage(server.workspace, "0.3.0") == 2 && server.versionOf(2) == "0.3.0" && readText(server.program(2)) == "three");
    server.cancel();
    assert(!server.waiting && slots.next == Launch(1));

    // One that keeps failing is given up, and said to have been. It is not disturbed while it is tried.
    unpack("four");
    server.stage(server.workspace, "0.4.0");
    foreach (n; 0 .. MOST_FAILURES)
    {
        assert(slots.next == Launch(2, true));
        assert(collectExceptionMsg(server.goBack()) == "Version 0.4.0 is still being tried. Wait until it is accepted or given up.");
        slots.failed();
    }
    // A service that was itself started again counts on.
    slots = new Slots(root);
    slots.copied("aside");
    assert(slots.failures == MOST_FAILURES && slots.next == Launch(1, false, 2, true));
    // Until the version before it has proved itself again, the copies made for the update are there to go back to.
    slots.failed();
    slots = new Slots(root);
    assert(slots.next == Launch(1, false, 0, true) && slots.failures == 1 && slots.copies == "aside");
    // While it fails no update comes between, and neither does one that was named before.
    assert(collectExceptionMsg(server.mayUpdate()) == "Version 0.1.0 does not run on what the last update left. Wait until it does, or the databases are put back.");
    write(buildPath(root, "service.next"), "2\n");
    assert(slots.next == Launch(1, false, 0, true) && !slots.restoring);
    remove(buildPath(root, "service.next"));
    slots.failed();
    slots.failed();
    assert(slots.restoring && new Slots(root).restoring && slots.next == Launch(1, false, 0, true));
    slots.accept(1);
    assert(slots.next == Launch(1) && !slots.failures);
    server.load();
    assert(server.good == 1 && !server.trying && server.rejected == "0.4.0");
    assert(collectExceptionMsg(server.goBack()) == "There is no earlier version to go back to.");

    // One that works is the good one, the next goes where the old one was, and the way back is tried too.
    unpack("five");
    server.stage(server.workspace, "0.5.0");
    assert(slots.next == Launch(2, true) && slots.rejected is null);
    slots.failed();
    assert(slots.next == Launch(2, true));
    slots.accept(2);
    assert(slots.next == Launch(2) && !slots.failures && !slots.waiting);
    assert(server.goBack() == "0.1.0" && slots.next == Launch(1, true));
    slots.accept(1);
    server.load();
    assert(server.good == 1 && server.other == 2 && server.versionOf(2) == "0.5.0");

    // With the state lost, the versions are still there.
    write(buildPath(root, "service.state"), "");
    slots = new Slots(root);
    slots.install([PROGRAM], "0.1.0");
    assert(slots.good == 1 && slots.versionOf(2) == "0.5.0");
}
