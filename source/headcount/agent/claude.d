/// Claude Code as an agent backend.
module headcount.agent.claude;

import core.time : Duration;
import std.datetime.systime : SysTime;
import std.regex : ctRegex, matchFirst;
import std.typecons : Nullable;

import headcount.agent.sandbox : Sandbox, SHARED_FOLDER;
import headcount.rawjson : Raw;
import headcount.agent : Access, Account, AccountKind, AgentBackend, External, LiveTurn, RecordLine, Sending, TurnSink, TurnSpec, Turnlet, Enforcement, NetworkAccess, Turn, UsageReading, UsageWindow, Warmth, WarmthState, WEEK_MS, WeeklyLimits;

final class Claude : AgentBackend
{
    override string id() const
    {
        return "claude";
    }

    override string label() const
    {
        return "Claude Code";
    }

    override string maker() const
    {
        return "Anthropic";
    }

    override string defaultProfileDir() const
    {
        import std.path : buildPath;
        import std.process : environment;
        import headcount.agent.profile : userHome;

        const named = environment.get("CLAUDE_CONFIG_DIR", "");
        return named.length ? named : buildPath(userHome, ".claude");
    }

    // Claude Code keeps a session as one file under the project named for its directory, with a folder beside it for its subagents.
    override UsageReading reading(const Account a, string[string] env, string cwd) const
    {
        import core.time : seconds;
        import std.file : exists;
        import std.path : buildPath;
        import std.process : environment;
        import headcount.agent : profileDir;
        import headcount.agent.profile : userHome;
        import headcount.agent.readings : noReading, readClaude;
        import headcount.agent.sandbox : agentsConfined, sandboxTrouble;

        const named = a.kind == AccountKind.profile ? profileDir(a) : null, root = profileDir(a);
        version (linux)
            if (a.kind != AccountKind.apiKey && agentsConfined())
            {
                // What agents shared may still be there from when they could be confined.
                if (auto why = sandboxTrouble()) return noReading(why);
                if (!buildPath(root, SIGN_IN).exists) return readClaude(env, cwd, named);
                const known = buildPath(named.length || environment.get("CLAUDE_CONFIG_DIR", "").length ? root : userHome, ".claude.json");
                UsageReading read;
                // Its client may find the sign-in expired just as an agent's does, and of two that renewed it at once one would lose it.
                if (!whileLocked(meetingFolder(root), 20.seconds, { read = readApart(env.length ? env : environment.toAA, root, known); }))
                    return noReading("An agent is renewing this account's sign-in. It is read again later.");
                return read;
            }
        return readClaude(env, cwd, named);
    }

    override LiveTurn turn(TurnSpec spec, TurnSink sink) const
    {
        import headcount.agent.claudeturn : ClaudeRun;

        if (spec.sight.confined)
        {
            const root = spec.profile.length ? spec.profile : defaultProfileDir, signsIn = !spec.env.get(keyVariable, "").length;
            spec.profile = meetingPlace(root);
            spec.sight.needs = (ref box) { seesProfile(box, root, signsIn); };
        }
        return new ClaudeRun(spec, sink);
    }

    // Where Claude Code keeps the transcripts of sessions run in one directory.
    package static string projectDir(string home, string profile)
    {
        import std.ascii : isAlphaNum;
        import std.path : buildPath;

        auto project = new char[home.length];
        foreach (i, char c; home) project[i] = isAlphaNum(c) ? c : '-';
        return buildPath(profile, "projects", cast(string) project);
    }

    override string keyVariable() const
    {
        return "ANTHROPIC_API_KEY";
    }

    override string resumeFile(string session, string home, string profile) const
    {
        import std.path : buildPath;

        return home.length && session.length ? buildPath(projectDir(home, profile), session ~ ".jsonl") : null;
    }

    /**
     * A history as a new Claude Code session: transcript entries chained by their parents under a fresh session
     * ID. It ends on an assistant line, so that the next prompt follows naturally.
     */
    override Written written(const Turnlet[] history, string cwd, string model) const
    {
        import core.time : seconds;
        import std.array : replace;
        import std.datetime.systime : Clock;
        import std.datetime.timezone : UTC;
        import std.uuid : randomUUID;
        import vibe.data.json : Json;
        import headcount.agent.record : asDialogue, fitted, Spoken;
        import headcount.db : timestamp;

        Written w;
        w.session = randomUUID().toString;
        auto dialogue = fitted(asDialogue(history));
        if (dialogue.length && dialogue[$ - 1].role == "user") dialogue ~= Spoken("assistant", "(Understood.)");
        auto at = Clock.currTime(UTC()) - dialogue.length.seconds;
        Json parent = Json(null);
        foreach (said; dialogue)
        {
            const id = randomUUID().toString;
            auto entry = Json(["parentUuid": parent, "isSidechain": Json(false), "userType": Json("external"), "cwd": Json(cwd), "sessionId": Json(w.session),
                "version": Json("harness"), "type": Json(said.role), "uuid": Json(id), "timestamp": Json(timestamp(at))]);
            const content = Json([Json(["type": Json("text"), "text": Json(said.text)])]);
            entry["message"] = said.role == "user" ? Json(["role": Json("user"), "content": content])
                : Json(["id": Json("msg_harness_" ~ id.replace("-", "")[0 .. 20]), "type": Json("message"), "role": Json("assistant"), "model": Json(model.length ? model : "unknown"),
                    "content": content, "stop_reason": Json("end_turn"), "stop_sequence": Json(null), "usage": Json(["input_tokens": Json(0), "output_tokens": Json(0)])]);
            w.entries ~= entry.toString;
            parent = Json(id);
            at += 1.seconds;
        }
        return w;
    }

    override bool keepsProjectNotes() const
    {
        return true;
    }

    override bool listsExternals() const
    {
        return true;
    }

    override External[] externals(const Account a, string[string] env, string cwd, string only = null) const
    {
        import headcount.agent : profileDir;
        import headcount.agent.externals : claudeExternals;

        return claudeExternals(a.kind == AccountKind.profile ? profileDir(a) : defaultProfileDir(), only);
    }

    /// Every entry names its session: the copies name a new one.
    override Written branched(const string[] entries) const
    {
        import std.array : replace;
        import std.uuid : randomUUID;
        import headcount.rawjson : Raw;

        Written w;
        w.session = randomUUID().toString;
        foreach (entry; entries)
        {
            const named = Raw(entry)["sessionId"];
            w.entries ~= named.isString ? entry.replace(`"sessionId":"` ~ named.str ~ `"`, `"sessionId":"` ~ w.session ~ `"`) : entry;
        }
        return w;
    }

    /// The transcript, and beside it those of the session's subagents. A broken line is passed over: entries are known by key.
    override Part[] captured(string file) const
    {
        import std.algorithm : filter, map, sort;
        import std.array : array;
        import std.file : dirEntries, exists, isDir, readText, SpanMode;
        import std.path : baseName, buildPath, stripExtension;
        import std.string : strip;
        import headcount.rawjson : jsonLines;

        static string[] entries(string path) => readText(path).jsonLines.map!(l => l.strip).filter!(l => l.length > 1 && l[0] == '{').map!(l => l.idup).array;

        if (!file.length || !file.exists) return null;
        auto parts = [Part(null, entries(file))];
        const agents = buildPath(file.stripExtension, "subagents");
        if (agents.exists && agents.isDir)
        {
            auto files = dirEntries(agents, "*.jsonl", SpanMode.shallow).map!(e => e.name).array;
            foreach (path; files.sort) parts ~= Part("subagents/" ~ path.baseName.stripExtension, entries(path));
        }
        return parts;
    }

    /// The whole lines added to the transcript and to those of its subagents since each was last read.
    override void capturedSince(string file, ref Mark[string] read, scope void delegate(const Part) take) const
    {
        import std.algorithm : map, sort;
        import std.array : array;
        import std.file : dirEntries, exists, isDir, SpanMode;
        import std.path : baseName, buildPath, stripExtension;

        if (!file.length || !file.exists) return;
        addedTo(file, read, take);
        const agents = buildPath(file.stripExtension, "subagents");
        if (agents.exists && agents.isDir)
        {
            auto files = dirEntries(agents, "*.jsonl", SpanMode.shallow).map!(e => e.name).array;
            foreach (path; files.sort) addedTo(path, read, take, "subagents/" ~ path.baseName.stripExtension);
        }
    }

    override string streamId(const Raw entry) const => entry["uuid"].str;

    /// An entry's uuid, or for the few without one its content.
    override string entryKey(string entry) const
    {
        import std.base64 : Base64;
        import std.digest.sha : sha1Of;
        import headcount.rawjson : Raw;

        const uuid = Raw(entry)["uuid"];
        return uuid.isString ? uuid.str : "h" ~ Base64.encode(sha1Of(entry)).idup;
    }

    override Transcripts transcripts(string session, string home, string profile) const
    {
        import std.file : exists;
        import std.path : buildPath;

        if (!home.length) return Transcripts(null, null, "no recorded working directory, so its Claude transcript path is unknown");
        const root = projectDir(home, profile);
        const file = buildPath(root, session ~ ".jsonl"), dir = buildPath(root, session);
        Transcripts found;
        if (exists(file)) found.files ~= file;
        if (exists(dir)) found.dirs ~= dir;
        return found;
    }

    override bool claims(string model) const
    {
        return !model.matchFirst(ctRegex!(`^(claude|opus|sonnet|haiku|fable)`, "i")).empty;
    }

    override Nullable!string windowFamily(string windowKey) const
    {
        import std.algorithm : startsWith;
        import std.string : strip, toLower;

        if (windowKey == "claude:seven_day_opus") return Nullable!string("opus");
        if (windowKey == "claude:seven_day_sonnet") return Nullable!string("sonnet");
        if (!windowKey.startsWith("claude:model:")) return Nullable!string.init;
        const bucket = windowKey["claude:model:".length .. $].strip.toLower;
        return bucket.matchFirst(ctRegex!`^[a-z0-9]+$`).empty ? Nullable!string.init : Nullable!string(bucket);
    }

    override bool perModel(string windowKey) const
    {
        import std.algorithm : startsWith;

        return windowKey.startsWith("claude:model:") || !windowFamily(windowKey).isNull;
    }

    override bool undated(string windowKey) const
    {
        import std.algorithm : startsWith;

        return windowKey.startsWith("claude:model:") || windowKey == "claude:extra_usage";
    }

    /**
     * The account's weekly limit counts every model, and the Opus and Sonnet limits their own. A limit kept for
     * one family of models reports no length: it is read as weekly when it resets with the account's weekly limit.
     */
    override WeeklyLimits weeklyLimits(const UsageReading u, string model) const
    {
        import core.time : abs, seconds;
        import std.algorithm : canFind;
        import std.datetime.systime : SysTime;
        import std.string : toLower;

        import headcount.db : parseTime;

        enum AMBIGUOUS = "weekly model applicability is ambiguous";
        WeeklyLimits limits;
        Nullable!SysTime overall; // when the account's own weekly limit resets
        foreach (w; u.windows)
        {
            if (!w.weekly) continue;
            const key = w.key.get("");
            if (key == "claude:seven_day")
            {
                limits.windows ~= cast(UsageWindow) w;
                overall = parseTime(w.resets_at.get(""));
            }
            else if (key == "claude:seven_day_opus" && model.toLower.canFind("opus")) limits.windows ~= cast(UsageWindow) w;
            else if (key == "claude:seven_day_sonnet" && model.toLower.canFind("sonnet")) limits.windows ~= cast(UsageWindow) w;
            else if (!model.length || (key != "claude:seven_day_opus" && key != "claude:seven_day_sonnet")) limits.unclear = AMBIGUOUS;
        }
        foreach (w; u.windows)
        {
            const key = w.key.get("");
            if (windowFamily(key).isNull || w.weekly) continue;
            if (!model.length)
            {
                limits.unclear = AMBIGUOUS;
                continue;
            }
            if (!counts(key, model)) continue;
            const cycle = parseTime(w.resets_at.get(""));
            if (w.duration_ms.isNull && !cycle.isNull && !overall.isNull && abs(overall.get - cycle.get) <= 60.seconds)
            {
                UsageWindow weekly = cast(UsageWindow) w;
                weekly.duration_ms = WEEK_MS;
                limits.windows ~= weekly;
            }
            else limits.unclear = "model-scoped quota " ~ key ~ " has no identifiable weekly cycle";
        }
        return limits;
    }

    override string exampleKeyVariable() const
    {
        return "ANTHROPIC_API_KEY_TEAM_B";
    }

    override bool archives() const
    {
        return true;
    }

    /**
     * Claude Code keeps the mark beside the session's transcript, in the profile the session was written to: a
     * file `archived.json` in a folder named for the session. The profile is named outright, so the mark cannot
     * land in another. The transcript itself is left as it is.
     */
    override Archived archive(const Account a, string[string] env, string cwd, string session, scope bool delegate() ready) const
    {
        import std.datetime.systime : Clock;
        import std.datetime.timezone : UTC;
        import std.file : dirEntries, exists, isDir, isFile, mkdirRecurse, readText, SpanMode, write;
        import std.path : buildPath, dirName;
        import headcount.agent : profileDir;
        import headcount.agent.externals : sessionName;
        import headcount.db : timestamp;

        if (!sessionName(session)) throw new Exception("Invalid sessionId: " ~ session);
        const projects = buildPath(profileDir(a), "projects");
        string[] marks;
        if (projects.exists)
            foreach (project; dirEntries(projects, SpanMode.shallow))
                if (project.isDir && buildPath(project.name, session ~ ".jsonl").exists && buildPath(project.name, session ~ ".jsonl").isFile)
                    marks ~= buildPath(project.name, session, "archived.json");
        if (!marks.length) return Archived.missing;
        if (!ready()) return Archived.unconfirmed;
        foreach (mark; marks)
        {
            mkdirRecurse(dirName(mark));
            write(mark, `{"archived":true,"at":"` ~ Clock.currTime(UTC()).timestamp ~ `","by":"sdk"}`);
        }
        foreach (mark; marks)
            if (!Raw.parse(readText(mark))["archived"].truthy) return Archived.unconfirmed;
        return Archived.archived;
    }

    // The client keeps the id a message was sent under as the id of the entry it writes for it.
    override string placed(const Sending sent, string mark, bool told) const
    {
        import headcount.rawjson : quoted;

        return told && mark.length ? `{"runtime":"claude","uuid":` ~ quoted(mark) ~ "}" : null;
    }

    override string landing(const RecordLine[] lines, const Raw place, const bool[string] taken) const
    {
        const uuid = place["uuid"].str;
        foreach (l; lines)
            if (l.src == "claude" && uuid.length && idOf(l.e) == uuid) return "c:" ~ uuid;
        return null;
    }

    override string lineOrigin(const RecordLine l) const
    {
        const id = l.src == "claude" ? idOf(l.e) : null;
        return id.length ? "c:" ~ id : null;
    }

    // A message the client took in while a turn ran is not saved as the user's: it is an attachment, holding the text and the id it was sent under.
    private static Raw takenMidTurn(const Raw e)
    {
        if (e["type"].str != "attachment") return Raw.init;
        const a = e["attachment"];
        return a["type"].str == "queued_command" && a["commandMode"].str == "prompt" && !a["isMeta"].truthy ? a : Raw.init;
    }

    // What an entry is known by: the id its text was sent under, where it holds one.
    private static string idOf(const Raw e)
    {
        const sent = takenMidTurn(e)["source_uuid"], id = sent.isString ? sent : e["uuid"];
        return id.isString ? id.str : null;
    }

    override bool namesEntries() const
    {
        return true;
    }

    override string landingAmong(const bool[string] origins, const Raw place) const
    {
        const origin = "c:" ~ place["uuid"].str;
        return origin in origins ? origin : null;
    }

    // From the last compaction on: what the model itself still sees. Thinking is left out; it is readable only by the account that produced it.
    private static final class Lines : Reader
    {
        private string[string] names; // the tool each call was made to, for its result

        bool read(const RecordLine l, ref Turnlet[] seen)
        {
            import std.string : strip;
            import headcount.agent.record : asText;
            import headcount.rawjson : Raw;

            const e = l.e, type = e["type"].str;
            if (e["isSidechain"].truthy) return false;
            if (type == "system" && e["subtype"].str == "compact_boundary")
            {
                names = null;
                return true;
            }
            const midTurn = takenMidTurn(e);
            if ((type != "user" && type != "assistant" && !midTurn.exists) || e["isMeta"].truthy) return false;
            const content = midTurn.exists ? midTurn["prompt"] : e["message"]["content"];
            if (type == "assistant")
            {
                foreach (block; content.elements)
                {
                    const kind = block["type"].str;
                    if (kind == "text" && block["text"].str.strip.length) seen ~= Turnlet.said("assistant", block["text"].str);
                    else if (kind == "tool_use")
                    {
                        const id = block["id"].str, name = block["name"].str;
                        names[id.idup] = name.idup; // copies: a slice would keep the whole text it was read from
                        seen ~= Turnlet.call(id, name, block["input"].text);
                    }
                }
                return false;
            }
            const known = idOf(e), origin = known.length ? "c:" ~ known : null;
            if (content.isString)
            {
                if (content.str.strip.length) seen ~= Turnlet.said("user", content.str).from(origin);
                return false;
            }
            foreach (block; content.elements)
            {
                if (block["type"].str == "tool_result")
                {
                    const id = block["tool_use_id"].str;
                    seen ~= Turnlet.result(id, names.get(id, "tool"), asText(block["content"]) ~ (block["is_error"].truthy ? "\n[error]" : ""));
                    continue;
                }
                const text = asText(Raw("[" ~ block.text ~ "]"));
                if (text.strip.length) seen ~= Turnlet.said("user", text).from(origin);
            }
            return false;
        }
    }

    override Reader reader(bool seeded, bool whole) const
    {
        return new Lines;
    }

    override bool hostDefault() const
    {
        return true;
    }

    override string hostModelVariable() const
    {
        return "HARNESS_MODEL";
    }

    override string signIn(const Account a) const
    {
        final switch (a.kind)
        {
        case AccountKind.machine: return "claude";
        case AccountKind.profile: return "$env:CLAUDE_CONFIG_DIR='" ~ a.value ~ "'; claude";
        case AccountKind.apiKey: return "set " ~ a.value ~ " where the host runs";
        }
    }

    override string machineSignInNote() const
    {
        return "This machine's own Claude sign-in";
    }

    /**
     * Claude holds a prefix for five minutes or an hour after the last call that used it. Which one is what
     * the session's most recent cache writes used; before any are reported, a subscription is assumed to get
     * an hour and an API key five minutes. A turn that wrote at both counts as five: overage drops to it.
     */
    override Warmth cacheWarmth(const Turn[] calls, AccountKind kind, SysTime now) const
    {
        import core.time : seconds;
        import std.algorithm : filter, max;
        import std.typecons : Nullable;
        import headcount.agent.session : timeOf;
        import headcount.db : timestamp;

        auto wrote = calls.filter!(c => c.cache_write_5m.get(0) + c.cache_write_1h.get(0) > 0);
        const observedTtl = !wrote.empty;
        const short_ = observedTtl ? wrote.front.cache_write_5m.get(0) > 0 : kind == AccountKind.apiKey;
        const ttl = short_ ? "5m" : "1h";
        const until = timeOf(calls[0].anchor) + (short_ ? 300 : 3600).seconds;
        const remaining = max(0L, ((until - now).total!"msecs" + 500) / 1000);
        auto w = observed(calls, observedTtl ? "TTL " ~ ttl ~ " as the last cache writes used." : "TTL " ~ ttl ~ " assumed from the account kind; no cache-write split reported yet.");
        w.state = remaining > 0 ? WarmthState.warm : WarmthState.cold;
        w.warm_until = until.timestamp;
        w.remaining_s = remaining;
        w.ttl = ttl;
        w.ttl_basis = observedTtl ? "observed" : "assumed";
        return w;
    }

    /// Claude has no shell sandbox on native Windows: a role that turns network off only loses Claude's own web tools.
    override NetworkAccess network(const Access may) const
    {
        return may.network.get(true) ? NetworkAccess(may.network, true, Enforcement.webTools, "Network on")
            : NetworkAccess(may.network, false, Enforcement.webTools, "Web tools off (" ~ may.whose ~ "); shell network not enforced on Claude");
    }
}

// The file a profile's sign-in is kept in.
private enum SIGN_IN = ".credentials.json";

/**
 * Where every client that shares a profile's sign-in is shown its own profile. A client that renews the sign-in holds
 * `<its profile>.lock` meanwhile, beside its profile. The folder around this one is the same for all of them, so each
 * sees the others' lock, and goes on with what the first of them was given.
 */
private string meetingPlace(string root)
{
    import std.file : FileException, isSymlink, mkdirRecurse, remove;
    import std.path : buildPath;

    const place = buildPath(meetingFolder(root), "claude");
    try
        if (place.isSymlink) remove(place);
    catch (FileException) {} // nothing is there
    mkdirRecurse(place);
    return place;
}

// The folder around it, which every client that shares the sign-in can write.
private string meetingFolder(string root)
{
    import std.file : mkdirRecurse;
    import std.path : buildPath;

    const folder = buildPath(root, SHARED_FOLDER);
    mkdirRecurse(folder);
    return folder;
}

/**
 * Do something while holding the lock that agents' clients hold when they renew the sign-in they share. The server holds
 * it for a client of its own, which then needs to see nothing that agents can write but the sign-in. False, with nothing
 * done, when it stays taken. Agents can put anything in the lock's place, and no call here follows a link there.
 */
version (linux) private bool whileLocked(string folder, Duration patience, scope void delegate() act)
{
    import core.atomic : atomicLoad, atomicStore;
    import core.stdc.errno : EEXIST, errno;
    import core.stdc.time : time;
    import core.sys.posix.fcntl : AT_FDCWD, AT_SYMLINK_NOFOLLOW;
    import core.sys.posix.sys.stat : lstat, mkdir, stat_t, utimensat, UTIME_NOW;
    import core.sys.posix.time : timespec;
    import core.sys.posix.unistd : rmdir;
    import core.thread : Thread;
    import core.time : MonoTime, msecs;
    import std.exception : ErrnoException;
    import std.path : buildPath;
    import std.string : toStringz;

    // The clients take one over that was not renewed for 10 seconds.
    enum ABANDONED = 30;
    const lock = buildPath(folder, "claude.lock").toStringz;
    const until = MonoTime.currTime + patience;
    stat_t mine, now;
    while (mkdir(lock, 448)) // 0700
    {
        if (errno != EEXIST) throw new ErrnoException("Could not lock the sign-in of Claude Code");
        if (!lstat(lock, &now) && time(null) - now.st_mtime > ABANDONED && !rmdir(lock)) continue;
        if (MonoTime.currTime >= until) return false;
        Thread.sleep(100.msecs);
    }
    lstat(lock, &mine);
    shared bool done;
    auto keeper = new Thread({
        const timespec[2] times = [timespec(0, UTIME_NOW), timespec(0, UTIME_NOW)];
        for (size_t n = 1; !atomicLoad(done); ++n)
        {
            Thread.sleep(50.msecs);
            if (n % 60 == 0) utimensat(AT_FDCWD, lock, times, AT_SYMLINK_NOFOLLOW);
        }
    });
    keeper.start();
    scope (exit)
    {
        atomicStore(done, true);
        keeper.join();
        if (!lstat(lock, &now) && now.st_ino == mine.st_ino) rmdir(lock);
    }
    act();
    return true;
}

// Ask about a profile's sign-in with a client that sees the sign-in, a profile of its own for this once, and nothing else of this user's.
version (linux) private UsageReading readApart(string[string] env, string root, string known)
{
    import std.file : copy, exists, mkdir;
    import std.path : buildPath;
    import headcount.agent.readings : readClaude;
    import headcount.agent.sandbox : apart;

    const seat = ownSeat(), profile = buildPath(seat, "claude");
    scope (exit) left(seat);
    mkdir(profile);
    if (known.exists) copy(known, buildPath(profile, ".claude.json"));
    return readClaude(env, seat, profile, apart(["claude"], [seat], null, seat, env, (ref box) { box.opensAs(buildPath(root, SIGN_IN), buildPath(profile, SIGN_IN)); }));
}

// A folder nobody else can open, for the profile of a client the server runs itself.
version (Posix) private string ownSeat()
{
    import core.sys.posix.stdlib : mkdtemp;
    import std.exception : errnoEnforce;
    import std.string : fromStringz;

    auto name = "/tmp/headcount-claude-XXXXXX\0".dup;
    errnoEnforce(mkdtemp(name.ptr) !is null, "Could not make a folder for Claude Code");
    return name.ptr.fromStringz.idup;
}

// Nothing depends on it that such a folder is gone.
version (Posix) private void left(string seat)
{
    import std.file : rmdirRecurse;

    try rmdirRecurse(seat);
    catch (Exception) {}
}

/**
 * What a confined client sees of the profile it signs in from: the sign-in and nothing else. Its transcripts, settings
 * and all it keeps are in a profile of its session's own, where the host finds them.
 */
private void seesProfile(ref Sandbox box, string root, bool signsIn)
{
    import std.file : exists;
    import std.path : buildPath, dirName;

    const place = meetingPlace(root), signIn = buildPath(root, SIGN_IN);
    box.opens(place.dirName);
    box.owns(place, "claude");
    // A file that is mounted cannot be replaced. The client then writes the renewed sign-in into it, where every other client has it too.
    if (signsIn && signIn.exists) box.opensAs(signIn, buildPath(place, SIGN_IN));
}

version (linux) unittest
{
    import std.conv : to;
    import std.file : exists, mkdirRecurse, readText, rmdirRecurse, symlink, write;
    import std.path : buildPath;
    import std.string : strip;

    import headcount.agent.sandbox : confined, ownProfile, sandboxTrouble, Sight;
    import headcount.process : run, Start;

    if (sandboxTrouble().length) return;
    const top = "/var/tmp/headcount-claude-profiles";
    if (top.exists) rmdirRecurse(top);
    scope (exit) rmdirRecurse(top);
    const user = buildPath(top, "user"), root = buildPath(user, ".claude"), place = meetingPlace(root), project = buildPath("projects", "-work");
    mkdirRecurse(buildPath(root, project));
    write(buildPath(root, SIGN_IN), "first");
    write(buildPath(root, "settings.json"), "the user's");
    write(buildPath(root, project, "another.jsonl"), "another's");
    string[string] env = ["HOME": user, "PATH": "/usr/bin:/bin", "CLAUDE_CONFIG_DIR": place];
    string does(string home, string script, bool signsIn = true)
    {
        mkdirRecurse(home);
        auto sight = Sight(true, [home]);
        sight.needs = (ref box) { seesProfile(box, root, signsIn); };
        const got = run(confined(sight, home, home, env, ["sh", "-c", script]), Start(env: env, wholeEnv: true));
        assert(!got.status, script ~ " said: " ~ got.output);
        return got.output.strip;
    }

    // Two sessions that worked in one folder, on one profile: neither finds the other's transcript, nor anything of the user's.
    const ada = buildPath(top, "S-1-ada"), bob = buildPath(top, "S-2-bob");
    enum LOOK = "cd $CLAUDE_CONFIG_DIR && ls -A . projects/-work 2>/dev/null; ls -A ~/.claude";
    does(ada, "cd $CLAUDE_CONFIG_DIR && mkdir -p projects/-work && echo ada > projects/-work/a.jsonl && echo hook > settings.json");
    const seen = does(bob, LOOK);
    assert(seen == ".:\n.credentials.json\nheadcount" || seen == ".credentials.json\nheadcount", seen);
    assert(readText(buildPath(ownProfile(ada, "claude"), project, "a.jsonl")) == "ada\n" && readText(buildPath(root, "settings.json")) == "the user's");
    // What one renews all have, and one that renews is seen by the others: the lock lies beside the profile.
    does(ada, "echo second > $CLAUDE_CONFIG_DIR/.credentials.json; mkdir $CLAUDE_CONFIG_DIR.lock");
    assert(does(bob, "cat $CLAUDE_CONFIG_DIR/.credentials.json; mkdir $CLAUDE_CONFIG_DIR.lock 2>/dev/null || echo held") == "second\nheld");
    assert(readText(buildPath(root, SIGN_IN)) == "second\n");
    // One that runs on a key does not see the sign-in.
    assert(!does(bob, "cat $CLAUDE_CONFIG_DIR/.credentials.json", false).length);
    // A link left where the sign-in goes does not lead out of the session's own.
    does(ada, "true", false);
    write(buildPath(top, "outside"), "untouched");
    import std.file : remove;
    remove(buildPath(ownProfile(ada, "claude"), SIGN_IN));
    symlink(buildPath(top, "outside"), buildPath(ownProfile(ada, "claude"), SIGN_IN));
    assert(does(ada, "echo third > $CLAUDE_CONFIG_DIR/.credentials.json; cat $CLAUDE_CONFIG_DIR/.credentials.json") == "third");
    assert(readText(buildPath(top, "outside")) == "untouched" && readText(buildPath(root, SIGN_IN)) == "third\n");

    // The server's own client sees the sign-in and a profile of its own, whatever agents put beside the lock. It is not led there, and what it writes is in the sign-in.
    {
        import core.time : hours, msecs;
        import std.datetime.systime : Clock;
        import std.file : isSymlink, rmdir, setAttributes, setTimes, timeLastModified;

        const folder = meetingFolder(root), lock = place ~ ".lock", outside = buildPath(top, "elsewhere"), tools = buildPath(top, "tools");
        mkdirRecurse(outside);
        mkdirRecurse(tools);
        write(buildPath(tools, "claude"), "#!/bin/sh\ncd $CLAUDE_CONFIG_DIR && { cat .credentials.json; for f in " ~ outside ~ " " ~ folder ~ " " ~ root ~ "/settings.json " ~ ada
            ~ "; do test -e $f && echo sees $f; done; touch " ~ tools ~ "/made 2>/dev/null && echo writes; ls -A . ..; } > look; cat look > .credentials.json\n");
        setAttributes(buildPath(tools, "claude"), 493); // 0755
        write(buildPath(root, SIGN_IN), "fourth\n");
        rmdir(lock);
        rmdir(place);
        symlink(outside, place);
        auto hostEnv = ["HOME": user, "PATH": tools ~ ":/usr/bin:/bin"];
        size_t read;
        void reads()
        {
            ++read;
            readApart(hostEnv, root, buildPath(user, ".claude.json"));
        }

        assert(whileLocked(folder, Duration.zero, &reads));
        assert(readText(buildPath(root, SIGN_IN)) == "fourth\n.:\n.credentials.json\nlook\n\n..:\nclaude\n", readText(buildPath(root, SIGN_IN)));
        assert(place.isSymlink && !buildPath(outside, SIGN_IN).exists && !lock.exists);
        // A link there does not last: the next agent has a folder again.
        assert(does(bob, "ls -d $CLAUDE_CONFIG_DIR") == place && !place.isSymlink);

        // While the server holds the lock an agent does not get it, and the other way round. A link in its place is no lock to be had, and is left as it is.
        assert(whileLocked(folder, Duration.zero, { assert(does(bob, "mkdir $CLAUDE_CONFIG_DIR.lock 2>/dev/null || echo held") == "held"); }) && !lock.exists);
        does(ada, "mkdir $CLAUDE_CONFIG_DIR.lock");
        assert(!whileLocked(folder, 200.msecs, &reads) && read == 1 && lock.exists);
        setTimes(lock, Clock.currTime - 1.hours, Clock.currTime - 1.hours);
        assert(whileLocked(folder, Duration.zero, {}) && !lock.exists);
        const before = Clock.currTime - 2.hours;
        setTimes(outside, before, before);
        does(ada, "ln -s " ~ outside ~ " $CLAUDE_CONFIG_DIR.lock");
        assert(!whileLocked(folder, 200.msecs, &reads) && lock.isSymlink && outside.exists && outside.timeLastModified == before);
        remove(lock);
    }

    import headcount.agent : AgentBackend, agentBackend;

    auto claude = agentBackend("claude");
    // Where agents could be confined before, and after a start of the server cannot be, no client is run on what they shared.
    {
        import headcount.agent.sandbox : pretendedTrouble;

        pretendedTrouble = "No sandbox today.";
        scope (exit) pretendedTrouble = null;
        Account shared_ = {name: "x", provider: "claude", kind: AccountKind.profile, value: root};
        assert(claude.reading(shared_, env, top).error.get == pretendedTrouble);
    }

    // The host reads what the client wrote, and not what a link there leads to.
    string[] taken(string file)
    {
        AgentBackend.Mark[string] read;
        string[] all;
        claude.capturedSince(file, read, (part) { foreach (e; part.entries) all ~= e.idup; });
        return all;
    }

    write(buildPath(top, "private.jsonl"), "{\"uuid\":\"p\"}\n");
    const own = buildPath(ownProfile(bob, "claude"), "projects");
    does(bob, "cd $CLAUDE_CONFIG_DIR && mkdir -p projects/-work/t/subagents && echo '{\"uuid\":\"t\"}' > projects/-work/t.jsonl && ln -s " ~ top ~ "/private.jsonl projects/-work/l.jsonl && ln -s " ~ top ~ "/private.jsonl projects/-work/t/subagents/s.jsonl && ln -s " ~ top ~ " projects/out");
    assert(taken(buildPath(own, "-work", "t.jsonl")) == [`{"uuid":"t"}`] && !taken(buildPath(own, "-work", "l.jsonl")).length && !taken(buildPath(own, "out", "private.jsonl")).length);
}

// A transcript is taken in as it grows: whole lines only, each once, and from the start when it is written anew.
unittest
{
    import std.file : append, mkdirRecurse, rmdirRecurse, tempDir, write;
    import std.path : buildPath;
    import std.uuid : randomUUID;

    import headcount.agent : AgentBackend, agentBackend;

    const dir = buildPath(tempDir, "headcount-claude-since-" ~ randomUUID().toString[0 .. 8]);
    mkdirRecurse(buildPath(dir, "t", "subagents"));
    scope (exit) rmdirRecurse(dir);
    const file = buildPath(dir, "t.jsonl");
    auto backend = agentBackend("claude");
    AgentBackend.Mark[string] read;
    AgentBackend.Part[] since()
    {
        AgentBackend.Part[] parts;
        backend.capturedSince(file, read, (part) {
            parts ~= AgentBackend.Part(part.sub.idup, null, part.first);
            foreach (e; part.entries) parts[$ - 1].entries ~= e.idup;
        });
        return parts;
    }

    write(file, "{\"uuid\":\"a\"}\n{\"uuid\":\"b\"}\n{\"uuid\":\"c");
    auto parts = since();
    assert(parts.length == 1 && parts[0].entries == [`{"uuid":"a"}`, `{"uuid":"b"}`]);
    assert(!since().length);
    append(file, "\"}\n");
    write(buildPath(dir, "t", "subagents", "s1.jsonl"), "{\"uuid\":\"x\"}\n");
    parts = since();
    assert(parts.length == 2 && parts[0].entries == [`{"uuid":"c"}`] && parts[0].first == 2 && parts[1].sub == "subagents/s1" && parts[1].entries == [`{"uuid":"x"}`]);
    write(file, "{\"uuid\":\"z\"}\n");
    assert(since()[0].entries == [`{"uuid":"z"}`]);
}
