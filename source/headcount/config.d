/**
 * The server's settings file.
 *
 * `headcount.conf` beside the program holds what the server is run with, one `key = value` to a line. A line
 * that starts with `#` is a comment. What the file sets wins over the environment, and a command-line flag
 * wins over the file, so that the file is where a server's settings are found.
 */
module headcount.config;

/// A setting the file may hold.
struct Setting
{
    string key;
    string variable; /// the environment variable the rest of the server reads it from; empty when `serve` reads it itself
    string about;
}

/// Every setting, in the order a written file lists them.
immutable Setting[] SETTINGS = [
    Setting("serve_home", "HARNESS_SERVE_HOME", "the folder holding companies.json and the sign-in database"),
    Setting("port", "", "the port answered on (4780)"),
    Setting("max_agents", "", "the most agent turns run at once"),
    Setting("paused", "", "true starts with all agents paused until someone resumes them"),
    Setting("web_dir", "HARNESS_WEB_DIR", "the folder the web client is served from"),
    Setting("web_port", "", "serve the web client on this port by itself, and no pages on the other"),
    Setting("allowed_origins", "HARNESS_ALLOWED_ORIGINS", "other origins whose pages may call the API, comma-separated and exact"),
    Setting("public_origin", "HARNESS_PUBLIC_ORIGIN", "the https origin people reach the server by from elsewhere; it then serves no pages and answers only who signs in"),
    Setting("remember_days", "HARNESS_REMEMBER_DAYS", "how long a remembered sign-in lasts (30)"),
    Setting("auth_db", "HARNESS_AUTH_DB", "the sign-in database, when not auth.db in the serve home"),
    Setting("forge_token_store", "HARNESS_FORGE_TOKEN_STORE", "where forge tokens are kept, when not beside the sign-in database"),
    Setting("mirror_root", "HARNESS_MIRROR_ROOT", "an absolute folder to keep repository mirrors in, when not in each company's home"),
    Setting("worker_workdirs", "HARNESS_WORKER_WORKDIRS", "folders every agent of the server's own company may write in"),
    Setting("account", "HARNESS_ACCOUNT", "the account sessions use when nothing names one"),
    Setting("model", "HARNESS_MODEL", "the Claude model sessions use when nothing names one"),
    Setting("codex_model", "HARNESS_CODEX_MODEL", "the Codex model sessions use when nothing names one"),
    Setting("codex_bin", "HARNESS_CODEX_BIN", "the Codex client, when not the one on PATH"),
    Setting("agy_bin", "HARNESS_AGY_BIN", "the Antigravity client, when not the one installed"),
    Setting("codex_sandbox", "HARNESS_CODEX_SANDBOX", "the sandbox Codex agents run in"),
    Setting("codex_windows_sandbox", "HARNESS_CODEX_WINDOWS_SANDBOX", "elevated or unelevated"),
    Setting("codex_network", "HARNESS_CODEX_NETWORK", "off removes network access from Codex agents"),
    Setting("agent_isolation", "HEADCOUNT_AGENT_ISOLATION", "off lets agents on Linux see all the server's user can, not only their own folders"),
    Setting("agent_readable", "HEADCOUNT_AGENT_READABLE", "files and folders every agent on Linux may read besides the system's, a JSON list of absolute paths"),
    Setting("log_requests", "HEADCOUNT_LOG_REQUESTS", "1 reports what each request cost"),
    Setting("slow_sql_ms", "HEADCOUNT_SLOW_SQL_MS", "report each statement that takes this many milliseconds or more"),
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
            if (auto value = s.key in values) environment[s.variable] = *value;
    return values;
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
    string read;
    assert(collectExceptionMsg(loadConfig("no-such-file.conf", read)) == "There is no settings file no-such-file.conf.");
}
