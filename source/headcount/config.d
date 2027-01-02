/**
 * The server's settings file.
 *
 * `headcount.conf` beside the program holds what the server is run with, one `key = value` to a line. A line
 * that starts with `#` is a comment. What the file sets wins over the environment, and a command-line flag
 * wins over the file, so that the file is where a server's settings are found.
 */
module headcount.config;

/// What a setting's value looks like.
enum Kind : string
{
    text = "text",
    number = "number",
    toggle = "toggle",
    choice = "choice",
}

/// When a setting that was changed counts.
enum Takes : string
{
    now = "now",
    turn = "turn", /// from each agent's next turn
    restart = "restart",
}

/// A setting the file may hold.
struct Setting
{
    string key;
    string variable; /// the environment variable the rest of the server reads it from; empty when `serve` reads it itself
    string about;
    Takes takes;
    Kind kind = Kind.text;
    string usual; /// what holds when it is not set, where that is a value
    string[] choices;
    long least, most; /// the bounds of a number
    /// It is changed in the file only, by whoever has the machine: it names programs the server runs or folders it
    /// opens, or keeps agents from them, and none of that is to be had by whoever gets hold of an administrator's sign-in.
    bool inFileOnly;
    string also; /// the environment variable `serve` itself takes it from when nothing else gives it, where that is no `variable`

    /// What the environment the server was started with gives it, null for nothing.
    string inherited() const
    {
        import std.process : environment;

        const name = variable.length ? variable : also;
        if (!name.length) return null;
        if (auto was = name in before) return *was;
        return environment.get(name, null);
    }
}

/// Every setting, in the order a written file lists them.
immutable Setting[] SETTINGS = [
    Setting("serve_home", "HARNESS_SERVE_HOME", "the folder holding companies.json and the sign-in database", Takes.restart, inFileOnly: true),
    Setting("port", "", "the port answered on", Takes.restart, Kind.number, "4780", null, 0, ushort.max, also: "PORT"),
    Setting("max_agents", "", "the most agent turns run at once", Takes.now, Kind.number, "100", null, 1, 1000),
    Setting("paused", "", "true starts with all agents paused until someone resumes them", Takes.restart, Kind.toggle, "false"),
    Setting("web_dir", "HARNESS_WEB_DIR", "the folder the web client is served from", Takes.restart, inFileOnly: true),
    Setting("web_port", "", "serve the web client on this port by itself, and no pages on the other", Takes.restart, Kind.number, null, null, 1, ushort.max),
    Setting("allowed_origins", "HARNESS_ALLOWED_ORIGINS", "other origins whose pages may call the API, comma-separated and exact", Takes.now),
    Setting("public_origin", "HARNESS_PUBLIC_ORIGIN", "the https origin people reach the server by from elsewhere; it then serves no pages and answers only who signs in, and servers whose companies have access here", Takes.restart),
    Setting("server_name", "HARNESS_SERVER_NAME", "what people call this server, to tell it from others they use", Takes.now),
    Setting("remember_days", "HARNESS_REMEMBER_DAYS", "how many days a remembered sign-in lasts, from the next sign-in on", Takes.now, Kind.number, "30", null, 0, 9_999_999),
    Setting("auth_db", "HARNESS_AUTH_DB", "the sign-in database, when not auth.db in the serve home", Takes.restart, inFileOnly: true),
    Setting("forge_token_store", "HARNESS_FORGE_TOKEN_STORE", "where forge tokens are kept, when not beside the sign-in database", Takes.restart, inFileOnly: true),
    Setting("mirror_root", "HARNESS_MIRROR_ROOT", "an absolute folder to keep repository mirrors in, when not in each company's home", Takes.restart, inFileOnly: true),
    Setting("worker_workdirs", "HARNESS_WORKER_WORKDIRS", "folders every agent of the server's own company may write in, a JSON list of absolute paths", Takes.turn, inFileOnly: true),
    Setting("account", "HARNESS_ACCOUNT", "the account sessions use when nothing names one", Takes.turn),
    Setting("model", "HARNESS_MODEL", "the Claude model sessions use when nothing names one", Takes.turn),
    Setting("codex_model", "HARNESS_CODEX_MODEL", "the Codex model sessions use when nothing names one", Takes.turn),
    Setting("codex_bin", "HARNESS_CODEX_BIN", "the Codex client, when not the one on PATH", Takes.turn, inFileOnly: true),
    Setting("agy_bin", "HARNESS_AGY_BIN", "the Antigravity client, when not the one installed", Takes.restart, inFileOnly: true),
    Setting("codex_sandbox", "HARNESS_CODEX_SANDBOX", "the sandbox Codex agents run in", Takes.turn, Kind.choice, "confined", ["confined", "full"], inFileOnly: true),
    Setting("codex_windows_sandbox", "HARNESS_CODEX_WINDOWS_SANDBOX", "how Codex confines its agents on Windows", Takes.turn, Kind.choice, "unelevated", ["elevated", "unelevated"]),
    Setting("codex_network", "HARNESS_CODEX_NETWORK", "off removes network access from Codex agents", Takes.turn, Kind.choice, "on", ["on", "off"]),
    Setting("agent_isolation", "HEADCOUNT_AGENT_ISOLATION", "off lets agents on Linux see all the server's user can, not only their own folders", Takes.restart, Kind.choice, "on", ["on", "off"], inFileOnly: true),
    Setting("agent_readable", "HEADCOUNT_AGENT_READABLE", "files and folders every agent on Linux may read besides the system's, a JSON list of absolute paths", Takes.restart, inFileOnly: true),
    Setting("log_requests", "HEADCOUNT_LOG_REQUESTS", "true reports what each request cost", Takes.now, Kind.toggle, "false"),
    Setting("slow_sql_ms", "HEADCOUNT_SLOW_SQL_MS", "report each statement that takes this many milliseconds or more", Takes.now, Kind.number, null, null, 1, int.max),
];

/// What is wrong with a settings file, in words for whoever wrote it.
class ConfigError : Exception
{
    this(string msg) @safe pure nothrow
    {
        super(msg);
    }
}

/// The settings a file's text holds, by key. `file` names it in what is refused.
string[string] parseConfig(string text, string file)
{
    import std.algorithm : canFind, map;
    import std.array : array;
    import std.conv : to;
    import std.string : indexOf, lineSplitter, strip;

    string[string] values;
    size_t number;
    foreach (raw; text.lineSplitter)
    {
        number++;
        auto line = raw.strip;
        // A byte-order mark an editor left at the start is not part of the first key.
        if (number == 1 && line.length >= 3 && line[0 .. 3] == "\xEF\xBB\xBF") line = line[3 .. $].strip;
        if (!line.length || line[0] == '#') continue;
        const at = line.indexOf('=');
        const where = file ~ " line " ~ number.to!string ~ ": ";
        if (at < 1) throw new ConfigError(where ~ "expected key = value");
        const key = line[0 .. at].strip, value = line[at + 1 .. $].strip;
        if (!SETTINGS.map!(s => s.key).canFind(key)) throw new ConfigError(where ~ "there is no setting \"" ~ key ~ "\"");
        if (key in values) throw new ConfigError(where ~ "\"" ~ key ~ "\" is set twice");
        // Quotes around a whole value are for the reader; they are not part of it.
        values[key] = value.length >= 2 && value[0] == '"' && value[$ - 1] == '"' ? value[1 .. $ - 1] : value;
    }
    return values;
}

/// Where the settings file is looked for when none is named: beside the program.
string defaultConfigPath()
{
    import std.file : thisExePath;
    import std.path : buildPath, dirName;

    return buildPath(dirName(thisExePath()), "headcount.conf");
}

/**
 * Read a settings file and put what it sets where the server reads it. `named` is the file asked for, which
 * must be there; without one the file beside the program is read when there is one. Returns the settings,
 * and in `read` the file they came from, empty when none was read.
 */
string[string] loadConfig(string named, out string read)
{
    import std.file : exists, readText;
    import std.process : environment;

    const file = named.length ? named : defaultConfigPath();
    if (!file.exists)
    {
        if (named.length) throw new ConfigError("There is no settings file " ~ named ~ ".");
        return null;
    }
    auto values = parseConfig(readText(file), file);
    read = file;
    foreach (s; SETTINGS)
        if (s.variable.length)
            if (auto value = s.key in values)
            {
                // Kept for when the file no longer sets it.
                if (s.variable !in before) before[s.variable] = environment.get(s.variable, null);
                environment[s.variable] = *value;
            }
    return values;
}

// What the environment held for each setting that the file replaced, and what was changed since the start. Turns are
// started on threads of their own, so what they read is under a lock; the environment itself is not changed under them.
private __gshared string[string] before, changed;
private shared Object changing = new Object;

/// What a setting is now, by its variable: as it was last changed, or else as the server was started with it.
string configured(string variable, string otherwise = null)
{
    import std.process : environment;

    synchronized (changing)
    {
        if (auto value = variable in changed) return *value is null ? otherwise : *value;
    }
    return environment.get(variable, otherwise);
}

/// Change what a setting is for the rest of the server's run, null for unset.
void reconfigure(string variable, string value)
{
    synchronized (changing) changed[variable] = value;
}

/// Make the environment again what it was before the settings file was read, for a program started in this one's place: it reads the file itself, and must not take for inherited what the file no longer sets.
void forgetConfig()
{
    import std.process : environment;

    foreach (variable, value; before)
        if (value is null) environment.remove(variable);
        else environment[variable] = value;
    synchronized (changing)
    {
        before = null;
        changed = null;
    }
}

/// Refuse a value a setting cannot have. What only the part of the server that uses it can tell is left to that.
void checkValue(const Setting s, string value)
{
    import std.algorithm : any, canFind;
    import std.array : join;

    if (value.any!(c => c < ' ')) throw new ConfigError("\"" ~ s.key ~ "\" must be on one line.");
    final switch (s.kind)
    {
    case Kind.text: break;
    case Kind.number: wholeNumber(value, s.key, s.least, s.most); break;
    case Kind.toggle: truthy(value, s.key); break;
    case Kind.choice:
        if (!s.choices.canFind(value)) throw new ConfigError("\"" ~ s.key ~ "\" must be " ~ s.choices.join(" or ") ~ ", not \"" ~ value ~ "\".");
        break;
    }
}

/**
 * The text of a settings file with one setting changed, and everything else in it as it was: comments, order and
 * line ends. A setting that is not there yet goes below a line that has it commented out, or else at the end.
 * Without a value its line is taken out.
 */
string withSetting(string text, string key, string value)
{
    import std.algorithm : endsWith, max;
    import std.array : appender;
    import std.string : indexOf, lineSplitter, strip, stripLeft, stripRight;
    import std.typecons : Yes;

    // Quotes keep what reading the file would strip off.
    const given = value is null ? null : value != value.strip || (value.length > 1 && value[0] == '"' && value[$ - 1] == '"') ? '"' ~ value ~ '"' : value;
    const end = text.indexOf("\r\n") >= 0 ? "\r\n" : "\n";
    static string keyOf(string line)
    {
        const at = line.indexOf('=');
        return at < 1 ? null : line[0 .. at].strip;
    }

    string[] lines;
    foreach (line; text.lineSplitter!(Yes.keepTerminator)) lines ~= line;
    ptrdiff_t set = -1, offered = -1;
    foreach (i, line; lines)
    {
        auto bare = line.strip;
        if (!i && bare.length >= 3 && bare[0 .. 3] == "\xEF\xBB\xBF") bare = bare[3 .. $].strip;
        if (!bare.length) continue;
        if (bare[0] != '#')
        {
            if (keyOf(bare) == key) set = i;
        }
        else if (keyOf(bare[1 .. $].strip) == key) offered = i;
    }
    auto result = appender!string;
    foreach (i, line; lines)
    {
        if (i == set)
        {
            // The mark some editors begin a file with belongs to the file, not to this line.
            const mark = !i && line.length >= 3 && line[0 .. 3] == "\xEF\xBB\xBF" ? line[0 .. 3] : "";
            result ~= mark;
            if (value is null) continue;
            size_t at = line.indexOf('=') + 1;
            while (at < line.length && (line[at] == ' ' || line[at] == '\t')) at++;
            result ~= line[mark.length .. at] ~ given ~ line[max(at, line.stripRight.length) .. $];
            continue;
        }
        result ~= line;
        if (value is null || set >= 0 || i != offered) continue;
        if (!line.endsWith("\n")) result ~= end;
        result ~= key ~ " = " ~ given ~ end;
    }
    if (value !is null && set < 0 && offered < 0)
    {
        if (lines.length && !lines[$ - 1].endsWith("\n")) result ~= end;
        result ~= key ~ " = " ~ given ~ end;
    }
    return result[];
}

/// Whether a setting's value says yes.
bool truthy(string value, string key)
{
    import std.string : toLower;

    switch (value.toLower)
    {
    case "true", "yes", "on", "1": return true;
    case "false", "no", "off", "0", "": return false;
    default: throw new ConfigError("\"" ~ key ~ "\" must be true or false, not \"" ~ value ~ "\".");
    }
}

/// The whole number a setting's value is, within bounds.
long wholeNumber(string value, string key, long least, long most)
{
    import std.conv : ConvException, to;

    long number;
    bool read = true;
    try number = value.to!long;
    catch (ConvException) read = false;
    if (!read || number < least || number > most)
        throw new ConfigError("\"" ~ key ~ "\" must be a whole number from " ~ least.to!string ~ " to " ~ most.to!string ~ ", not \"" ~ value ~ "\".");
    return number;
}

unittest
{
    import std.exception : collectExceptionMsg;

    auto values = parseConfig("\xEF\xBB\xBF# the live server\n\nport = 4780\r\n  allowed_origins=http://127.0.0.1:8765, https://app.example \nweb_dir = \"D:\\Headcount Web\"\npaused=\n",
        "headcount.conf");
    assert(values == ["port": "4780", "allowed_origins": "http://127.0.0.1:8765, https://app.example", "web_dir": `D:\Headcount Web`, "paused": ""]);
    assert(collectExceptionMsg(parseConfig("port = 1\nprot = 2", "x.conf")) == `x.conf line 2: there is no setting "prot"`);
    assert(collectExceptionMsg(parseConfig("port", "x.conf")) == "x.conf line 1: expected key = value");
    assert(collectExceptionMsg(parseConfig("port=1\nport=2", "x.conf")) == `x.conf line 2: "port" is set twice`);
    assert(truthy("Yes", "paused") && !truthy("", "paused") && !truthy("off", "paused"));
    assert(collectExceptionMsg(truthy("maybe", "paused")) == `"paused" must be true or false, not "maybe".`);
    assert(wholeNumber("8", "max_agents", 1, 64) == 8);
    foreach (wrong; ["none", "0", "65", "", "4.5", "99999999999999999999"])
        assert(collectExceptionMsg(wholeNumber(wrong, "max_agents", 1, 64)) == `"max_agents" must be a whole number from 1 to 64, not "` ~ wrong ~ `".`);
    // No key is listed twice, and none shares a variable with another.
    bool[string] keys, variables;
    foreach (s; SETTINGS)
    {
        assert(s.key !in keys && (!s.variable.length || s.variable !in variables), s.key);
        keys[s.key] = true;
        if (s.variable.length) variables[s.variable] = true;
    }
    // Changed in the file, a setting's line is all that changes.
    enum FILE = "\xEF\xBB\xBF# ours\r\nport=4780\r\n\r\n#max_agents = 8\r\n# why: see the wiki\r\n  model =  opus  \r\npaused = no";
    assert(withSetting(FILE, "port", "4790") == "\xEF\xBB\xBF# ours\r\nport=4790\r\n\r\n#max_agents = 8\r\n# why: see the wiki\r\n  model =  opus  \r\npaused = no");
    assert(withSetting(FILE, "max_agents", "20") == "\xEF\xBB\xBF# ours\r\nport=4780\r\n\r\n#max_agents = 8\r\nmax_agents = 20\r\n# why: see the wiki\r\n  model =  opus  \r\npaused = no");
    assert(withSetting(FILE, "model", null) == "\xEF\xBB\xBF# ours\r\nport=4780\r\n\r\n#max_agents = 8\r\n# why: see the wiki\r\npaused = no");
    assert(withSetting(FILE, "account", "main") == FILE ~ "\r\naccount = main\r\n" && withSetting(FILE, "account", null) == FILE);
    assert(withSetting(null, "port", "1") == "port = 1\n" && withSetting("\xEF\xBB\xBFport = 1\n", "port", "2") == "\xEF\xBB\xBFport = 2\n");
    foreach (value; ["4", "", " spaced ", `"quoted"`, `["D:\\a = b", "c#d"]`, "a # b"])
        assert(parseConfig(withSetting(FILE, "account", value), "x.conf")["account"] == value, value);
    immutable(Setting) of(string key)
    {
        foreach (s; SETTINGS)
            if (s.key == key) return s;
        assert(0, key);
    }
    foreach (s; SETTINGS)
        if (s.usual.length) checkValue(s, s.usual);
    assert(collectExceptionMsg(checkValue(of("codex_sandbox"), "open")) == `"codex_sandbox" must be confined or full, not "open".`);
    assert(collectExceptionMsg(checkValue(of("model"), "a\nport = 1")) == `"model" must be on one line.`);
    assert(collectExceptionMsg(checkValue(of("max_agents"), "0")).length && collectExceptionMsg(checkValue(of("log_requests"), "maybe")).length);

    // What was changed holds from then on, for every thread.
    import std.process : environment;

    enum VARIABLE = "HEADCOUNT_TEST_SETTING";
    environment[VARIABLE] = "given";
    scope (exit) environment.remove(VARIABLE);
    assert(configured(VARIABLE) == "given" && configured("HEADCOUNT_TEST_UNSET", "usual") == "usual");
    reconfigure(VARIABLE, "changed");
    assert(configured(VARIABLE) == "changed" && environment[VARIABLE] == "given");
    reconfigure(VARIABLE, null);
    assert(configured(VARIABLE, "usual") == "usual");
    // What the file replaced in the environment is known, and put back for the program that comes after this one.
    {
        import std.file : remove, tempDir, write;
        import std.path : buildPath;

        const file = buildPath(tempDir, "headcount-config-test.conf"), days = of("remember_days"), port = of("port");
        write(file, "remember_days = 40\nport = 4790\n");
        scope (exit) remove(file);
        foreach (was; [null, "7"])
        {
            environment[days.variable] = "7";
            if (was is null) environment.remove(days.variable);
            string from;
            loadConfig(file, from);
            loadConfig(file, from);
            assert(environment[days.variable] == "40" && days.inherited == was);
            forgetConfig();
            assert(environment.get(days.variable, null) == was && configured(VARIABLE) == "given");
        }
        environment.remove(days.variable);
        const outer = environment.get("PORT", null);
        environment["PORT"] = "4999";
        scope (exit) if (outer is null) environment.remove("PORT"); else environment["PORT"] = outer;
        assert(port.inherited == "4999");
    }
    string read;
    assert(collectExceptionMsg(loadConfig("no-such-file.conf", read)) == "There is no settings file no-such-file.conf.");
}
