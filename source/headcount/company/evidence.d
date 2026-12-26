/**
 * Evidence on a ticket of a command that was run: what it was, how it ended, and its output.
 *
 * The output is kept in the vault, at most 64 KiB of it: of a longer one the head and the tail, with a line
 * between saying how much was left out. A screenshot may go with it. Nothing here runs anything.
 */
module headcount.company.evidence;

import std.conv : to;
import std.file : exists, isFile, mkdirRecurse, read, rename, rmdir, rmdirRecurse, write;
import std.path : buildPath, dirSeparator;
import std.typecons : Nullable;

import headcount.db : DB, found, now, parseTime, timestamp;
import headcount.company : Company;
import headcount.company.conversations : ImageFile;
import headcount.company.types;

/// The most that is kept of a command's output, in bytes of UTF-8.
enum LOG_CAP = 64 * 1024;
private enum HALF = LOG_CAP / 2 - 128;

/// A command to put on record.
struct Command
{
    StaffId by;
    SessionId session;
    TicketId ticket;
    ItemId item; /// the checklist item it proves, if one
    string command, cwd;
    long exitCode;
    string startedAt, endedAt;
    string note;
    string output; /// the output itself, or
    string file; /// the log it was written to
    Nullable!ImageFile screenshot;
}

/// A command on record.
struct CommandResult
{
    long id;
    TicketId ticket_id;
    Nullable!ItemId item_id;
    string command, cwd;
    long exit_code;
    string started_at, ended_at;
    StaffId staff_id;
    Nullable!SessionId session_id;
    VaultId vault_id;
    long original_bytes, retained_bytes;
    Nullable!string screenshot_mime;
    string note, created_at;
}

/// The head and tail of an output too long to keep whole, and how long it was.
struct Capped
{
    string text;
    ulong bytes;
}

// Bytes as text, with what is not UTF-8 replaced, as a reader of the log would see it.
private string decoded(const(ubyte)[] bytes)
{
    import std.encoding : sanitize;

    return sanitize((cast(const(char)[]) bytes).idup);
}

/// What is kept of an output given as text.
Capped capped(const(ubyte)[] output)
{
    if (output.length <= LOG_CAP) return Capped(decoded(output), output.length);
    return Capped(decoded(output[0 .. HALF]) ~ "\n[... " ~ (output.length - HALF * 2).to!string ~ " bytes omitted; head and tail retained ...]\n" ~ decoded(output[$ - HALF .. $]), output.length);
}

/// What is kept of an output in a file, however long the file: only its two ends are read.
Capped cappedFile(string path)
{
    import headcount.beneath : openReal;

    auto file = openReal(path);
    const size = file.size;
    if (size <= LOG_CAP) return capped(size ? file.rawRead(new ubyte[cast(size_t) size]) : null);
    auto head = file.rawRead(new ubyte[HALF]);
    file.seek(size - HALF);
    auto tail = file.rawRead(new ubyte[HALF]);
    return Capped(decoded(head) ~ "\n[... " ~ (size - HALF * 2).to!string ~ " bytes omitted; head and tail retained ...]\n" ~ decoded(tail), size);
}

final class Evidence
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    /// Put a command on record against a ticket, its output kept in the vault and linked from the ticket.
    CommandResult record(Command c)
    {
        import std.string : strip;
        import std.uuid : randomUUID;

        company.tickets.get(c.ticket);
        company.org.staff(c.by);
        if (!c.command.strip.length || !c.cwd.strip.length) fail("Command and cwd are required.");
        const started = parseTime(c.startedAt), ended = parseTime(c.endedAt);
        if (started.isNull || ended.isNull || ended.get < started.get) fail("Give valid started_at/ended_at timestamps in order.");
        if (c.session && company.sessions.get(c.session).staff_id != c.by) fail("Session belongs to another staff member.");
        if (c.item)
        {
            bool theirs;
            foreach (item; company.tickets.itemsOf(company.refer(c.ticket)))
                if (item.id == c.item) theirs = true;
            if (!theirs) fail("Checklist item does not belong to this ticket.");
        }
        Nullable!string mime;
        if (!c.screenshot.isNull) mime = company.conversations.checkImages([c.screenshot.get])[0].mime;
        auto log = c.file.length ? cappedFile(c.file) : capped(cast(const(ubyte)[]) c.output);
        // Bytes that were not UTF-8 grow when replaced: what is kept is bounded again.
        if (log.text.length > LOG_CAP)
            log.text = decoded(cast(const(ubyte)[]) log.text[0 .. HALF]) ~ "\n[... decoded output truncated; head and tail retained ...]\n" ~ decoded(cast(const(ubyte)[]) log.text[$ - HALF .. $]);

        // The files are written aside and moved into place inside the transaction that records them, so that a
        // record never names files that are not there. Only what this call made is cleared away when it fails.
        const root = company.context.vaultDir;
        const staged = buildPath(root, ".bundle-" ~ randomUUID().toString() ~ ".tmp");
        string placed, parent;
        bool madeParent;
        scope (failure)
        {
            if (staged.exists) rmdirRecurse(staged);
            if (placed.length && placed.exists) rmdirRecurse(placed);
            if (madeParent)
            {
                try rmdir(parent);
                catch (Exception)
                {
                    // Something else is in it: it stays.
                }
            }
        }
        mkdirRecurse(staged);
        write(buildPath(staged, "output.txt"), log.text);
        long bytes = log.text.length;
        if (!c.screenshot.isNull)
        {
            write(buildPath(staged, "screenshot"), c.screenshot.get.bytes);
            bytes += c.screenshot.get.bytes.length;
        }
        return db.tx({
            const vault = VaultId(db.insert("INSERT INTO vault (title,description,rel_path,staff_id,session_id,ticket_id,created_at) VALUES (?,?,?,?,?,?,?)",
                "Command: " ~ c.command.jsSlice(120), c.note, "", c.by, c.session ? Nullable!SessionId(c.session) : Nullable!SessionId.init, c.ticket, now()));
            const rel = vault.to!string ~ dirSeparator ~ "command-result";
            const destination = buildPath(root, rel);
            parent = buildPath(root, vault.to!string);
            if (destination.exists) throw new Exception("Vault destination already exists and was left untouched: " ~ destination);
            madeParent = !parent.exists;
            mkdirRecurse(parent);
            rename(staged, destination);
            placed = destination;
            db.run("UPDATE vault SET rel_path=?, bytes=? WHERE id=?", rel, bytes, vault);
            const id = db.insert("INSERT INTO command_results (ticket_id,item_id,command,cwd,exit_code,started_at,ended_at,staff_id,session_id,vault_id,original_bytes,retained_bytes,"
                ~ "screenshot_mime,note,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", c.ticket, c.item ? Nullable!ItemId(c.item) : Nullable!ItemId.init, c.command, c.cwd, c.exitCode,
                started.get.timestamp, ended.get.timestamp, c.by, c.session ? Nullable!SessionId(c.session) : Nullable!SessionId.init, vault, log.bytes, log.text.length, mime, c.note, now());
            company.links.link("T-" ~ c.ticket.to!string, "V-" ~ vault.to!string, c.by, "Command result R-" ~ id.to!string);
            return get(id);
        });
    }

    CommandResult get(long id)
    {
        auto row = db.one!CommandResult("SELECT * FROM command_results WHERE id=?", id);
        if (row.isNull) fail("No such command result: R-" ~ id.to!string);
        return row.get;
    }

    /// What is on record against a ticket, the latest first.
    CommandResult[] of(TicketId ticket)
    {
        return db.list!CommandResult("SELECT * FROM command_results WHERE ticket_id=? ORDER BY id DESC", ticket);
    }

    /// The end of what was kept of a command's output, begun at a whole character.
    string tail(long id, size_t most = 4000)
    {
        const text = output(id);
        if (text.length <= most) return text;
        size_t at = text.length - most;
        while (at < text.length && (text[at] & 0xC0) == 0x80) at++;
        return text[at .. $];
    }

    // Where a result's files lie. The vault's record of it must name the place this module puts them, and nothing else.
    private string folder(const CommandResult r)
    {
        import headcount.company.vault : within;
        import std.path : buildNormalizedPath;

        const expected = buildPath(company.context.vaultDir, r.vault_id.to!string, "command-result");
        const recorded = company.vault.path(r.vault_id);
        if (recorded.buildNormalizedPath != expected.buildNormalizedPath || !within(company.context.vaultDir, recorded)) fail("Invalid command vault path.");
        return expected;
    }

    /// The output kept of a command.
    string output(long id)
    {
        return cast(string) read(buildPath(folder(get(id)), "output.txt"));
    }

    /// The screenshot kept with a command, and its type.
    immutable(ubyte)[] screenshot(long id, out string mime)
    {
        const r = get(id);
        const dir = folder(r);
        if (r.screenshot_mime.isNull) fail("No screenshot on this command result.");
        mime = r.screenshot_mime.get;
        return cast(immutable(ubyte)[]) read(buildPath(dir, "screenshot"));
    }
}

unittest
{
    import std.algorithm : canFind, startsWith;
    import std.exception : collectExceptionMsg;
    import std.file : tempDir;
    import std.range : repeat;
    import std.array : join;

    import headcount.company : testCompany, testPosition;
    import headcount.company.context : CompanyContext;
    import headcount.company.org : Hire;
    import headcount.company.tickets : CreateTicket;

    // A short output is kept whole; of a long one, the two ends and a count of what lay between. Bytes that are not text are replaced.
    assert(capped(cast(const(ubyte)[]) "ok\n") == Capped("ok\n", 3));
    const long_ = cast(const(ubyte)[]) ("a".repeat(40_000).join ~ "b".repeat(40_000).join);
    const kept = capped(long_);
    assert(kept.bytes == 80_000 && kept.text.length < LOG_CAP && kept.text.startsWith("aaaa") && kept.text[$ - 4 .. $] == "bbbb"
        && kept.text.canFind("\n[... " ~ (80_000 - HALF * 2).to!string ~ " bytes omitted; head and tail retained ...]\n"));
    assert(capped([0x61, 0xFF, 0x62]).text == "a\uFFFDb");

    auto company = testCompany();
    scope (exit) company.close();
    const home = buildPath(tempDir, "headcount-evidence-test");
    if (home.exists) rmdirRecurse(home);
    scope (exit) if (home.exists) rmdirRecurse(home);
    company.db.context = new CompanyContext(home);
    mkdirRecurse(home);
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    testPosition(company, "coder", "Coder", PositionId.init, "worker");
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    const ticket = company.tickets.create(CreateTicket(by: manu, title: "Write the store", assignee: "ada"));
    const other = company.tickets.create(CreateTicket(by: manu, title: "Another"));

    Command run = {by: ada, ticket: ticket, command: "dub test", cwd: "/work", exitCode: 1, startedAt: "2026-12-01T10:00:00Z", endedAt: "2026-12-01T10:00:05+00:00", note: "Before the fix",
        output: "1 module FAILED\n"};
    const result = company.evidence.record(run);
    assert(company.evidence.of(ticket) == [result] && !company.evidence.of(other).length && company.evidence.tail(1) == "1 module FAILED\n" && company.evidence.tail(1, 7) == "FAILED\n");
    assert(result.id == 1 && result.exit_code == 1 && result.started_at == "2026-12-01T10:00:00.000Z" && result.ended_at == "2026-12-01T10:00:05.000Z" && result.original_bytes == 16
        && result.retained_bytes == 16 && result.screenshot_mime.isNull && result.item_id.isNull && result.note == "Before the fix");
    assert(company.evidence.output(1) == "1 module FAILED\n" && company.vault.path(result.vault_id) == buildPath(home, "vault", result.vault_id.to!string, "command-result"));
    assert(company.links.of(company.refer(ticket)).length == 1);
    string mime;
    assert(collectExceptionMsg(company.evidence.screenshot(1, mime)) == "No screenshot on this command result." && collectExceptionMsg(company.evidence.get(2)) == "No such command result: R-2");

    // A log file is read at its two ends only; a screenshot is kept beside the output and its type recorded.
    const logPath = buildPath(home, "build.log");
    write(logPath, long_);
    static immutable ubyte[] png = [0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0];
    run.output = null;
    run.file = logPath;
    run.screenshot = ImageFile("shot.png", png);
    const second = company.evidence.record(run);
    assert(second.original_bytes == 80_000 && second.retained_bytes == kept.text.length && company.evidence.output(2) == kept.text && second.screenshot_mime.get == "image/png");
    assert(company.evidence.screenshot(2, mime) == png && mime == "image/png");

    // What is refused leaves nothing behind.
    run.endedAt = "2026-12-01T09:00:00Z";
    assert(collectExceptionMsg(company.evidence.record(run)) == "Give valid started_at/ended_at timestamps in order.");
    run.endedAt = "soon";
    assert(collectExceptionMsg(company.evidence.record(run)) == "Give valid started_at/ended_at timestamps in order.");
    run.endedAt = run.startedAt;
    run.command = "  ";
    assert(collectExceptionMsg(company.evidence.record(run)) == "Command and cwd are required.");
    run.command = "dub test";
    run.item = ItemId(999);
    assert(collectExceptionMsg(company.evidence.record(run)) == "Checklist item does not belong to this ticket.");
    run.item = ItemId.init;
    run.screenshot = ImageFile("shot.png", cast(immutable(ubyte)[]) "not an image");
    assert(collectExceptionMsg(company.evidence.record(run)).length);
    import std.file : dirEntries, SpanMode;
    import std.algorithm : map;
    import std.array : array;
    import std.path : baseName;

    assert(dirEntries(buildPath(home, "vault"), SpanMode.shallow).map!(e => e.name.baseName).array.length == 2 && company.db.get("SELECT COUNT(*) AS n FROM command_results")["n"].get!long == 2);
}
