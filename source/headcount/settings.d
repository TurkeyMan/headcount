/**
 * The server's settings while it runs.
 *
 * They are kept in the settings file, which its operator may edit too. What is changed here is written there, and
 * what is changed there is taken up here. Most settings then hold at once or from each agent's next turn; the
 * others are said to need a restart.
 *
 * A setting is what the command line says, or else the file, or else the environment the server was started with,
 * or else what is usual. What is shown, what is put in force and what the next start would find all go by that.
 */
module headcount.settings;

import std.algorithm : any, filter;
import std.array : array;

import vibe.data.json : Json;

import headcount.config;

final class LiveSettings
{
    /// Looks at a value a setting is to have, null for what is usual, throws when it cannot be, and gives what puts it in force.
    alias Taker = void delegate() delegate(string value);

    /// Looks at all the settings together, as the next start would find them, the usual ones included, and throws when it could not start.
    void delegate(const string[string] values) startable;

    /// Where what was changed is reported.
    void delegate(string line) log;

    private string file;
    private const string[string] flags; // given on the command line, which wins over the file
    private Held[string] running; // what each setting was last put in force with
    private Taker[string] takers;
    private string seen; // the file as it was last taken up
    private string failing; // why it could not be read, so that this is said once

    private struct Held
    {
        string value; // null when nothing sets it
        string from = "default";
    }

    /// `file` need not be there yet. `started` is what the server was started with, by key, and `flags` those the command line gave.
    this(string file, const string[string] started, const string[string] flags)
    {
        this.file = file;
        this.flags = flags;
        foreach (s; SETTINGS) running[s.key] = held(s, started);
        // Not what is in the file now: that may have been changed since it was read for the start.
        seen = "\0";
    }

    // What a setting is with these values in the file.
    private Held held(const Setting s, const string[string] values) const
    {
        if (auto value = s.key in flags) return Held(*value, "command line");
        if (auto value = s.key in values) return Held(value.length ? *value : "", "file");
        const value = s.inherited;
        return value is null ? Held.init : Held(value, "environment");
    }

    /// Say how a setting is put in force while the server runs.
    void on(string key, Taker taker)
    {
        assert(SETTINGS.any!(s => s.key == key), key);
        takers[key] = taker;
    }

    /// Every setting: what it is, what the file says, and what a change of it takes.
    Json view()
    {
        import std.algorithm : map;

        string[string] saved;
        string fault;
        try saved = parseConfig(text(), file);
        catch (Exception e) fault = e.msg;
        Json[] all;
        bool waits;
        foreach (s; SETTINGS)
        {
            const now = running[s.key];
            auto kept = s.key in saved;
            const locked = (s.key in flags) !is null;
            const pending = !fault.length && needsStart(s) && !alike(s, held(s, saved).value, now.value);
            waits |= pending;
            auto j = Json(["key": Json(s.key), "about": Json(s.about), "kind": Json(cast(string) s.kind), "value": now.value.length ? Json(now.value) : Json(null),
                "saved": kept is null ? Json(null) : Json(*kept), "default": s.usual.length ? Json(s.usual) : Json(null), "takes": Json(cast(string) s.takes),
                "restart_needed": Json(pending), "editable": Json(!locked && !s.inFileOnly), "from": Json(now.from)]);
            if (locked) j["why_not"] = "It was given on the command line the server was started with, which wins over the file.";
            else if (s.inFileOnly) j["why_not"] = "It is changed in the settings file only.";
            if (s.choices.length) j["choices"] = Json(s.choices.map!(c => Json(c)).array);
            if (s.kind == Kind.number)
            {
                j["least"] = s.least;
                j["most"] = s.most;
            }
            all ~= j;
        }
        auto told = Json(["file": Json(file), "settings": Json(all), "restart_needed": Json(waits)]);
        // One who edited the file by hand hears what is wrong with it before a restart finds out.
        if (fault.length) told["fault"] = fault;
        return told;
    }

    /**
     * Change settings: write them to the file, and put in force what can be. A null value takes a setting out of
     * the file. All are looked at first, and one that cannot be leaves everything as it was.
     */
    void change(const string[string] wanted, string by)
    {
        // Edited by hand while the change was looked at, it is looked at again with what the file says now.
        foreach (attempt; 0 .. 3)
            if (changed(wanted, by)) return;
        throw new ConfigError("The settings file is being changed by someone else. Try again.");
    }

    private bool changed(const string[string] wanted, string by)
    {
        const now = text();
        auto values = parseConfig(now, file);
        string next = now;
        foreach (key, value; wanted)
        {
            const s = named(key);
            if (key in flags) throw new ConfigError("\"" ~ key ~ "\" was given on the command line the server was started with, which wins over the file.");
            if (s.inFileOnly) throw new ConfigError("\"" ~ key ~ "\" is changed in the settings file only.");
            if (value !is null) checkValue(s, value);
            next = withSetting(next, key, value);
            if (value is null) values.remove(key);
            else values[key] = value;
        }
        if (parseConfig(next, file) != values) throw new ConfigError("The settings file could not be changed. Edit it by hand.");
        void delegate()[] steps;
        foreach (key; wanted.byKey) steps ~= step(named(key), held(named(key), values));
        // A fault the file had before does not keep what holds at once from being changed.
        if (startable !is null && wanted.byKey.any!(key => needsStart(named(key))))
        {
            string[string] coming;
            foreach (s; SETTINGS)
            {
                const value = held(s, values).value;
                if (value !is null || s.usual.length) coming[s.key] = value is null ? s.usual : value;
            }
            startable(coming);
        }
        if (!(next == now ? text() == now : replace(now, next))) return false;
        seen = next;
        foreach (go; steps) go();
        foreach (key, value; wanted) report(key, value, by);
        // What else was changed by hand since the file was last looked at.
        takeUp(values);
        return true;
    }

    /// Take up what was changed in the file since it was last looked at. Called every few seconds.
    void reread() nothrow
    {
        try
        {
            string now;
            try now = text();
            catch (Exception e)
            {
                // Perhaps it is being written.
                if (failing != e.msg) say("[settings] the file could not be read again: " ~ e.msg);
                failing = e.msg;
                return;
            }
            failing = null;
            if (now == seen) return;
            seen = now;
            try takeUp(parseConfig(now, file));
            catch (ConfigError e) say("[settings] the file could not be read again: " ~ e.msg); // what was read before stays
        }
        catch (Exception) {}
    }

    // Put in force what the file says of each setting that can change while the server runs. One written wrong stays as it was, and the others are taken up.
    private void takeUp(const string[string] values)
    {
        foreach (s; SETTINGS)
        {
            const to = held(s, values);
            if (needsStart(s) || to == running[s.key]) continue;
            try
            {
                step(s, to)();
                report(s.key, to.from == "file" ? to.value : null, null);
            }
            catch (Exception e) say("[settings] " ~ file ~ ": " ~ e.msg);
        }
    }

    private static bool needsStart(const Setting s) => s.takes == Takes.restart;

    // Whether the server does the same with either value. Without one it does what is usual.
    private static bool alike(const Setting s, string a, string b)
    {
        import std.conv : to;

        string meant(string value)
        {
            if (value is null) value = s.usual;
            try
            {
                if (s.kind == Kind.toggle) return truthy(value, s.key) ? "true" : "false";
                if (s.kind == Kind.number && value.length) return wholeNumber(value, s.key, s.least, s.most).to!string;
            }
            catch (ConfigError) {}
            return value;
        }

        return a == b || meant(a) == meant(b);
    }

    private static immutable(Setting) named(string key)
    {
        foreach (s; SETTINGS)
            if (s.key == key) return s;
        throw new ConfigError("There is no setting \"" ~ key ~ "\".");
    }

    // What puts a setting in force, once its value was looked at. For one the next start reads that is nothing.
    private void delegate() step(const Setting s, const Held to)
    {
        if (to.value !is null) checkValue(s, to.value);
        auto taker = s.key in takers;
        void delegate() own;
        // Whatever is wrong with the value, the one who gave it is told.
        try if (taker !is null) own = (*taker)(to.value);
        catch (Exception e) throw new ConfigError(e.msg);
        if (needsStart(s)) return () {};
        const key = s.key, variable = s.variable;
        return {
            if (variable.length) reconfigure(variable, to.value);
            if (own !is null) own();
            running[key] = to;
        };
    }

    private void report(string key, string value, string by)
    {
        say("[settings] " ~ key ~ (value is null ? " is no longer set" : " = " ~ value) ~ (by.length ? ", by " ~ by : ", from the settings file")
            ~ (needsStart(named(key)) ? "; it counts from the next start" : ""));
    }

    private void say(string line)
    {
        if (log !is null) log(line);
    }

    private string text()
    {
        import std.file : exists, readText;

        return file.exists ? readText(file) : null;
    }

    version (unittest) private void delegate() staged; // what happens once the new text lies beside the file

    // Put beside the file and moved over it: whoever reads it finds the old text or the new, never half of one. When that
    // cannot be done the file is left alone. Says no, and leaves it alone too, when it is no longer the file that was read.
    private bool replace(string was, string next)
    {
        import std.file : exists, getAttributes, remove, rename, setAttributes;
        import std.stdio : File;
        import std.uuid : randomUUID;
        import headcount.company.context : realPath;

        string beside;
        bool moved;
        scope (exit) if (!moved && beside.length && beside.exists) remove(beside);
        try
        {
            // Through a link it is the file it leads to that is replaced, and the link stays.
            string leadsTo() => file.exists || linked(file) ? realPath(file) : file;
            const there = file.exists, target = leadsTo();
            beside = target ~ "." ~ randomUUID.toString ~ ".new";
            {
                auto made = File(beside, "wb");
                made.rawWrite(next);
                made.flush();
                made.sync();
            }
            version (Posix) if (there) setAttributes(beside, getAttributes(target));
            version (unittest) if (staged !is null) staged();
            // Looked at last, as writing takes its time: what somebody saved meanwhile is not to be lost.
            if (leadsTo() != target || text() != was) return false;
            rename(beside, target);
            return moved = true;
        }
        catch (Exception e)
        {
            // The paths are for whoever runs the server; the one who asked is told why.
            say("[settings] the file could not be replaced: " ~ e.msg);
            throw new ConfigError("The settings file could not be replaced, and is as it was: " ~ reason(e));
        }
    }

    // Why the system refused, without the paths it names.
    private static string reason(Exception e)
    {
        import std.exception : ErrnoException;
        import std.string : lastIndexOf;

        if (auto failed = cast(ErrnoException) e)
        {
            import core.stdc.string : strerror;
            import std.string : fromStringz;

            return failed.errno ? strerror(failed.errno).fromStringz.idup : e.msg;
        }
        const at = e.msg.lastIndexOf(": ");
        return at < 0 ? e.msg : e.msg[at + 2 .. $];
    }

    private static bool linked(string file)
    {
        import std.file : FileException, isSymlink;

        try return file.isSymlink;
        catch (FileException) return false;
    }
}

unittest
{
    import std.conv : to;
    import std.exception : collectException, collectExceptionMsg;
    import std.file : exists, mkdirRecurse, readText, rmdirRecurse, tempDir, put = write;
    import std.path : buildPath;

    import std.process : environment;

    // The port may come from the environment, also that of whoever runs this.
    const outer = environment.get("PORT", null);
    environment.remove("PORT");
    scope (exit) if (outer !is null) environment["PORT"] = outer;
    const root = buildPath(tempDir, "headcount-settings-test");
    if (root.exists) rmdirRecurse(root);
    mkdirRecurse(root);
    scope (exit) rmdirRecurse(root);
    const file = buildPath(root, "headcount.conf");
    put(file, "# ours\nport = 4780\nmax_agents = 8 \n");

    long most = 8;
    string[] said;
    auto live = new LiveSettings(file, ["port": "4780", "max_agents": "8", "paused": "true"], ["paused": "true", "auth_db": "elsewhere.db"]);
    live.log = (line) { said ~= line; };
    live.on("max_agents", (value) {
        const n = value is null ? 100 : wholeNumber(value, "max_agents", 1, 1000);
        return { most = n; };
    });
    live.on("allowed_origins", (value) {
        void delegate() nothing;
        if (value == "nonsense") throw new Exception("not an origin");
        return nothing;
    });
    live.startable = (values) {
        if (values.get("web_port", null).length && !values.get("web_dir", null).length) throw new ConfigError("web_port needs web_dir.");
    };
    static size_t files(string folder)
    {
        import std.file : dirEntries, SpanMode;
        import std.range : walkLength;

        return dirEntries(folder, SpanMode.shallow).walkLength;
    }

    Json row(string key)
    {
        foreach (j; live.view()["settings"])
            if (j["key"] == key) return j;
        assert(0, key);
    }

    // Changed, it holds at once and is in the file, whose other lines stay.
    live.change(["max_agents": "20"], "ada");
    assert(most == 20 && readText(file) == "# ours\nport = 4780\nmax_agents = 20 \n" && files(root) == 1);
    assert(row("max_agents")["from"] == "file" && row("paused")["from"] == "command line" && row("web_port")["from"] == "default");
    assert(row("max_agents")["value"] == "20" && row("max_agents")["saved"] == "20" && row("max_agents")["most"] == 1000 && said == ["[settings] max_agents = 20, by ada"]);
    // One the server is started with waits for the next start, and says so.
    live.change(["port": "4790"], "ada");
    assert(row("port")["value"] == "4780" && row("port")["saved"] == "4790" && row("port")["restart_needed"] == true && live.view()["restart_needed"] == true);
    live.change(["port": "4780"], "ada");
    assert(live.view()["restart_needed"] == false);

    // Nor is a restart needed for a value that comes to what there is already.
    {
        const other = buildPath(root, "other.conf");
        auto plain = new LiveSettings(other, null, null);
        put(other, "paused = off\nport = 4780\n");
        assert(plain.view()["restart_needed"] == false);
        put(other, "paused = yes\n");
        assert(plain.view()["restart_needed"] == true);
    }
    assert(row("auth_db")["value"] == "elsewhere.db" && row("auth_db")["from"] == "command line");
    // What cannot be is refused, and nothing of the same change is made.
    const before = readText(file);
    assert(collectExceptionMsg(live.change(["max_agents": "0", "port": "1"], "ada")).length && collectExceptionMsg(live.change(["prot": "1"], "ada")) == `There is no setting "prot".`);
    assert(collectExceptionMsg(live.change(["max_agents": "30", "web_port": "80"], "ada")) == "web_port needs web_dir.");
    assert(collectException!ConfigError(live.change(["allowed_origins": "nonsense"], "ada")).msg == "not an origin");
    foreach (key; ["serve_home", "codex_bin", "codex_sandbox", "agent_isolation"]) // what would let agents out, or run something else here
        assert(collectExceptionMsg(live.change([key: "full"], "ada")) == "\"" ~ key ~ "\" is changed in the settings file only.");
    assert(collectExceptionMsg(live.change(["paused": "false"], "ada")).length && row("paused")["editable"] == false);
    assert(most == 20 && readText(file) == before);

    // Edited by hand, it is taken up; a line written wrong does not keep the others from it.
    void edit(string text)
    {
        put(file, text);
        said = null;
        live.reread();
    }

    edit("max_agents = 5\nport = 1\ncodex_sandbox = open\n");
    assert(most == 5 && row("port")["restart_needed"] == true && row("codex_sandbox")["value"].type == Json.Type.null_ && said.length == 2);
    edit("max_agents == \nwhat\n");
    assert(most == 5 && live.view()["fault"].type == Json.Type.string && said.length == 1);
    assert(collectExceptionMsg(live.change(["max_agents": "6"], "ada")).length && most == 5);
    // The table says what the server does without a setting.
    import headcount.host : HostOptions;

    foreach (s; SETTINGS)
        if (s.key == "max_agents") assert(s.usual == HostOptions.init.maxConcurrent.to!string);
    // Taken out, a setting is what it is without one.
    edit("");
    assert(most == 100 && row("max_agents")["value"].type == Json.Type.null_ && row("max_agents")["default"] == "100");

    // A change made by hand and not yet looked at is taken up along with one made here, whatever it is about.
    put(file, "max_agents = 5\n");
    live.change(["allowed_origins": "https://a.example"], "ada");
    assert(most == 5 && row("max_agents")["value"] == "5" && readText(file) == "max_agents = 5\nallowed_origins = https://a.example\n");
    // One made while the change is looked at is kept. If that goes on and on, the change is refused.
    int edits = 1;
    live.on("slow_sql_ms", (value) {
        if (edits-- > 0) put(file, "max_agents = " ~ (most + 1).to!string ~ "\n");
        void delegate() nothing;
        return nothing;
    });
    live.change(["slow_sql_ms": "9"], "ada");
    assert(most == 6 && readText(file) == "max_agents = 6\nslow_sql_ms = 9\n");
    edits = int.max;
    const busy = most;
    live.on("slow_sql_ms", (value) {
        put(file, "max_agents = " ~ (edits--).to!string ~ "\n");
        void delegate() nothing;
        return nothing;
    });
    assert(collectExceptionMsg(live.change(["slow_sql_ms": "10"], "ada")) == "The settings file is being changed by someone else. Try again.");
    assert(most == busy && row("slow_sql_ms")["value"] == "9");
    // So it is with one made once the new text is ready to take the file's place.
    live.on("slow_sql_ms", (value) {
        void delegate() nothing;
        return nothing;
    });
    put(file, "max_agents = 6\n");
    edits = 1;
    live.staged = { if (edits-- > 0) put(file, "# mine\nmax_agents = 12\n"); };
    live.change(["slow_sql_ms": "11"], "ada");
    assert(edits == -1 && most == 12 && readText(file) == "# mine\nmax_agents = 12\nslow_sql_ms = 11\n" && files(root) == 2);
    live.staged = { put(file, "max_agents = " ~ (++edits + 20).to!string ~ "\n"); };
    assert(collectExceptionMsg(live.change(["slow_sql_ms": "13"], "ada")) == "The settings file is being changed by someone else. Try again.");
    assert(most == 12 && row("slow_sql_ms")["value"] == "11" && readText(file) == "max_agents = 22\n" && files(root) == 2);
}

// A file that cannot be replaced is left as it was, and so is what the server does.
unittest
{
    import std.exception : collectExceptionMsg;
    import std.algorithm : canFind, startsWith;
    import std.file : dirEntries, exists, mkdirRecurse, readText, rmdirRecurse, SpanMode, tempDir, put = write;
    import std.path : buildPath;
    import std.range : walkLength;

    const root = buildPath(tempDir, "headcount-settings-kept");
    if (root.exists) rmdirRecurse(root);
    mkdirRecurse(root);
    scope (exit) rmdirRecurse(root);
    const file = buildPath(root, "headcount.conf");
    enum TEXT = "# ours\nmax_agents = 8\n";
    put(file, TEXT);
    long most = 8;
    auto live = new LiveSettings(file, ["max_agents": "8"], null);
    live.on("max_agents", (value) {
        const n = wholeNumber(value, "max_agents", 1, 1000);
        return { most = n; };
    });
    string refusal;
    version (Windows)
    {
        import std.stdio : File;

        // Whoever has it open keeps it from being replaced.
        auto open = File(file, "rb");
        refusal = collectExceptionMsg(live.change(["max_agents": "20"], "ada"));
        open.close();
    }
    else
    {
        import core.sys.posix.unistd : geteuid;
        import std.conv : octal;
        import std.file : isSymlink, remove, setAttributes, symlink;

        // Nothing can be put beside it. Root can everywhere.
        if (geteuid() != 0)
        {
            setAttributes(root, octal!555);
            scope (exit) setAttributes(root, octal!755);
            refusal = collectExceptionMsg(live.change(["max_agents": "20"], "ada"));
        }
        else refusal = "The settings file could not be replaced";
    }
    assert(refusal.startsWith("The settings file could not be replaced") && !refusal.canFind(root), refusal);
    assert(readText(file) == TEXT && most == 8 && dirEntries(root, SpanMode.shallow).walkLength == 1);
    foreach (j; live.view()["settings"])
        if (j["key"] == "max_agents") assert(j["value"] == "8" && j["saved"] == "8");
    // What a link leads to is replaced, and the link stays.
    version (Posix)
    {
        const link = buildPath(root, "link.conf");
        symlink(file, link);
        auto through = new LiveSettings(link, ["max_agents": "8"], null);
        through.change(["max_agents": "9"], "ada");
        assert(link.isSymlink && readText(file) == "# ours\nmax_agents = 9\n" && dirEntries(root, SpanMode.shallow).walkLength == 2);
        // Led elsewhere meanwhile, even to the same text, it is the new target that is changed.
        const other = buildPath(root, "other.conf");
        put(other, readText(file));
        through.staged = {
            through.staged = null;
            remove(link);
            symlink(other, link);
        };
        through.change(["max_agents": "10"], "ada");
        assert(link.isSymlink && readText(file) == "# ours\nmax_agents = 9\n" && readText(other) == "# ours\nmax_agents = 10\n");
    }
}

// Without a value in the file, a setting is what the environment the server was started with says.
unittest
{
    import std.file : remove, tempDir, put = write;
    import std.path : buildPath;
    import std.process : environment;

    const file = buildPath(tempDir, "headcount-settings-inherited.conf");
    scope (exit) remove(file);
    const outer = environment.get("PORT", null);
    environment["HARNESS_REMEMBER_DAYS"] = "7";
    environment["PORT"] = "4999";
    scope (exit)
    {
        forgetConfig();
        environment.remove("HARNESS_REMEMBER_DAYS");
        if (outer is null) environment.remove("PORT");
        else environment["PORT"] = outer;
    }
    enum TEXT = "remember_days = 40\npublic_origin = https://a.example\n";
    put(file, TEXT);
    string read;
    auto live = new LiveSettings(file, loadConfig(file, read), null);
    string days = "40";
    live.on("remember_days", (value) { return { days = value; }; });
    string[string] coming;
    live.startable = (values) { foreach (key, value; values) coming[key] = value; };
    Json row(string key)
    {
        foreach (j; live.view()["settings"])
            if (j["key"] == key) return j;
        assert(0, key);
    }

    assert(row("remember_days")["value"] == "40" && row("remember_days")["from"] == "file");
    foreach (byHand; [false, true])
    {
        if (byHand)
        {
            put(file, "public_origin = https://a.example\n");
            live.reread();
        }
        else live.change(["remember_days": null], "ada");
        assert(days == "7" && configured("HARNESS_REMEMBER_DAYS") == "7" && row("remember_days")["value"] == "7" && row("remember_days")["from"] == "environment");
        put(file, TEXT);
        live.reread();
        assert(days == "40" && configured("HARNESS_REMEMBER_DAYS") == "40");
    }
    // One the file no longer sets waits for the restart that ends it.
    assert(row("public_origin")["restart_needed"] == false);
    live.change(["public_origin": null], "ada");
    assert(row("public_origin")["restart_needed"] == true && row("public_origin")["value"] == "https://a.example" && "public_origin" !in coming);
    live.change(["public_origin": "https://a.example"], "ada");
    assert(row("public_origin")["restart_needed"] == false);
    // The port the environment gives is the one in use, and the one the next start would find.
    assert(row("port")["value"] == "4999" && row("port")["from"] == "environment" && coming["port"] == "4999" && coming["max_agents"] == "100");
    live.change(["port": "4999"], "ada");
    assert(row("port")["restart_needed"] == false);
    live.change(["port": "4780"], "ada");
    assert(row("port")["restart_needed"] == true && coming["port"] == "4780");
}
