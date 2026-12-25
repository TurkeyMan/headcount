/**
 * The tool table: everything a member of a company can do, by name.
 *
 * A tool is a D function marked `@tool`. Its first parameter is the `Caller`, which fixes who acts, so a
 * tool can only ever act as its caller. Its second, when it has one, is a struct of arguments. From that
 * struct come both the check of what a caller sends and the schema an agent is shown; `@doc` on a field
 * is the field's description. The function returns text, or a value that is sent as JSON.
 *
 * The same table serves agent sessions (as MCP tools) and people (through the web client).
 */
module headcount.tools;

import core.time : Duration;
import std.algorithm : canFind, map;
import std.array : array, join;
import std.conv : to;
import std.traits : EnumMembers, FieldNameTuple, getUDAs, hasUDA, isArray, isSomeString, OriginalType, Parameters, ReturnType, TemplateArgsOf;
import std.typecons : Nullable;

import vibe.data.json : Json;

import headcount.company : Company;
import headcount.company.types;
import headcount.wire : nullable, toWire;

/// Who is calling, and from where.
struct Caller
{
    Company company;
    StaffId staff;
    SessionId session; /// the agent session the call comes from; zero for a person at the web client
}

/// Refuse a caller whose role does not carry management rights.
void requireManager(ref Caller c)
{
    if (!c.company.org.canManage(c.company.org.staff(c.staff))) fail("Your position does not carry management rights for this. Ask your manager.");
}

/// Marks a function as a tool.
struct tool
{
    string name, description;
    bool humanOnly; /// refused for agents
    bool strict; /// arguments the tool does not know are refused rather than ignored
}

/// Reads an operation a tool queued, for the caller who queued it: what the tool would have answered had the work been done at once, or null while it is not.
alias Settled = Nullable!Json function(ref Caller, long operation);

/// Marks a tool that queues work for the host and answers with its operation, naming the function that reads that operation.
struct settledBy(alias read)
{
}

/// Describes one argument to whoever calls the tool.
struct doc
{
    string text;
}

/// A reference given as text ("T-12") or as a bare number (12).
struct RefArg
{
    string text;

    long id() const => parseId(text);
}

/// A choice put to someone, with what comes of it. It is one text, and is also taken with the two given apart, as clients' own tools for asking take it.
struct Choice
{
    string text;
}

/// An image a tool shows its caller, with a line saying what it is.
struct Picture
{
    string caption, mime;
    immutable(ubyte)[] data;
}

/// What a tool gave back.
struct Output
{
    Json value; /// a string for text, anything else for data
    Nullable!Picture picture; /// an image in place of the value
    Waiting waiting; /// set in place of both by a call the host must do part of first

    /// Whether the call is yet to be finished.
    bool waits() const => waiting !is null;

    this(Json value)
    {
        this.value = value;
    }

    this(Picture picture)
    {
        this.picture = picture;
    }

    /// The output as text: text as it is, data as indented JSON, and of an image its caption, the image itself going only to callers that can look at one.
    string text() const
    {
        if (!picture.isNull) return picture.get.caption ~ "\n(An image: agents see it through attachment_view; the web UI shows it inline.)";
        return value.type == Json.Type.string ? value.get!string : value.toPrettyString;
    }
}

/// What is left of a call that waits for the host.
final class Waiting
{
    Nullable!Output delegate() poll; /// the call's output once the host has done its part; null while it has not, and a refusal is thrown
    void delegate() retire; /// drops what the call queued
    Duration within; /// how long the host's part may take

    this(Nullable!Output delegate() poll, void delegate() retire, Duration within)
    {
        this.poll = poll;
        this.retire = retire;
        this.within = within;
    }
}

/// Said to a caller whose wait ran out, and to one told to call again. The host's part of a call is, so far, always reading pull request heads.
enum WAITED_TOO_LONG = "Timed out waiting for Serve to read PR heads. Nothing was recorded. Retry shortly.";
/// ditto
string callAgain(string tool) => "Serve is reading PR heads. Nothing was recorded. Repeat " ~ tool ~ " now with the same arguments to continue.";

/// The session a caller calls from, when it calls from one.
Nullable!SessionId sessionOf(ref Caller c) => c.session ? Nullable!SessionId(c.session) : Nullable!SessionId.init;

/// A tool as the table holds it.
struct Tool
{
    string name, description;
    bool humanOnly;
    Json schema; /// JSON Schema of the arguments
    string signature; /// the arguments in one line, see `signatureOf`
    Output function(ref Caller, Json) run;
    Settled settled;
}

private Output output(T)(T result)
{
    static if (is(T == Output)) return result;
    else static if (is(T == Awaited!U, U))
    {
        if (!result.waits) return output(result.now);
        Output o;
        o.waiting = new Waiting({
            auto done = result.poll();
            return done.isNull ? Nullable!Output.init : Nullable!Output(output(done.get));
        }, result.retire, result.within);
        return o;
    }
    else static if (is(T == Picture)) return Output(result);
    else return Output(toWire(result));
}

/// The tools a module declares.
Tool[] toolsIn(alias mod)()
{
    Tool[] found;
    static foreach (member; __traits(allMembers, mod))
    {{
        static if (is(typeof(__traits(getMember, mod, member)) == function))
        {
            alias fn = __traits(getMember, mod, member);
            static foreach (mark; getUDAs!(fn, tool))
            {{
                auto made = entry!(fn, mark);
                static foreach (wait; getUDAs!(fn, settledBy)) made.settled = &TemplateArgsOf!wait[0];
                found ~= made;
            }}
        }
    }}
    return found;
}

private Tool entry(alias fn, tool mark)()
{
    alias P = Parameters!fn;
    static assert(P.length >= 1 && P.length <= 2 && is(P[0] == Caller), "A tool takes the Caller, then at most one struct of arguments");
    static Output run(ref Caller caller, Json args)
    {
        static if (P.length == 2)
        {
            string[] issues;
            auto parsed = decode!(P[1])(args.type == Json.Type.undefined || args.type == Json.Type.null_ ? Json.emptyObject : args, "", issues, mark.strict);
            if (issues.length) throw new BadArguments("Bad arguments for " ~ mark.name ~ ": " ~ issues.join("; "));
            static if (is(ReturnType!fn == void))
            {
                fn(caller, parsed);
                return Output(Json("ok"));
            }
            else return output(fn(caller, parsed));
        }
        else return output(fn(caller));
    }

    static if (P.length == 2)
    {
        auto schema = schemaOf!(P[1]);
        const signature = signatureOf!(P[1]);
    }
    else
    {
        auto schema = Json(["type": Json("object"), "properties": Json.emptyObject]);
        const signature = "";
    }
    return Tool(mark.name, mark.description, mark.humanOnly, schema, signature, &run);
}

/// The table.
final class Tools
{
    private Tool[string] byName;
    Tool[] all;

    this(Tool[] tools)
    {
        all = tools;
        foreach (t; tools)
        {
            assert(t.name !in byName, "Two tools are named " ~ t.name);
            byName[t.name] = t;
        }
    }

    /// The tool of a name; null when there is none.
    Tool* find(string name) => name in byName;

    /// Call a tool. A call that would wait for the host is dropped and refused unless the caller `mayWait`, and then finishes it.
    Output call(ref Caller caller, string name, Json args = Json.undefined, bool mayWait = false)
    {
        auto found = name in byName;
        if (found is null) fail("No such tool: " ~ name);
        if (found.humanOnly && caller.company.org.staff(caller.staff).kind != StaffKind.human)
            fail(name ~ " is for humans only. Talk to the agent in a conversation instead.");
        auto output = found.run(caller, args);
        if (output.waits && !mayWait)
        {
            output.waiting.retire();
            fail(UNSERVED);
        }
        return output;
    }

    /**
     * Call a tool and wait for the host's part of it, looking every so often until the time for it is up.
     * `pause` waits without keeping the host from its work; `check`, when given, refuses a caller who has
     * since lost the right to the answer.
     */
    Output callWaiting(ref Caller caller, string name, Json args, scope void delegate(Duration) pause, scope void delegate() check = null)
    {
        import core.time : MonoTime, msecs;

        auto output = call(caller, name, args, pause !is null);
        if (!output.waits) return output;
        auto waiting = output.waiting;
        scope (exit) waiting.retire();
        for (const until = MonoTime.currTime + waiting.within; MonoTime.currTime < until;)
        {
            pause(250.msecs);
            if (check !is null) check();
            if (MonoTime.currTime >= until) break;
            auto done = waiting.poll();
            if (!done.isNull) return done.get;
        }
        fail(WAITED_TOO_LONG);
    }

    /// How a tool's queued operations are read; null for a tool that queues none, or is not there.
    Settled settled(string name)
    {
        auto found = name in byName;
        return found is null ? null : found.settled;
    }
}

/// Every tool there is.
Tools allTools()
{
    static Tools table;
    if (table is null)
    {
        import headcount.tools.conversations : conversations = thisModule;
        import headcount.tools.events : events = thisModule;
        import headcount.tools.forge : forge = thisModule;
        import headcount.tools.knowledge : knowledge = thisModule;
        import headcount.tools.org : org = thisModule;
        import headcount.tools.projects : projects = thisModule;
        import headcount.tools.pulls : pulls = thisModule;
        import headcount.tools.requests : requests = thisModule;
        import headcount.tools.sessions : sessions = thisModule;
        import headcount.tools.tickets : tickets = thisModule;
        import headcount.tools.vault : vault = thisModule;

        table = new Tools(toolsIn!conversations ~ toolsIn!events ~ toolsIn!forge ~ toolsIn!knowledge ~ toolsIn!org ~ toolsIn!projects ~ toolsIn!pulls ~ toolsIn!requests ~ toolsIn!sessions ~ toolsIn!tickets ~ toolsIn!vault);
    }
    return table;
}

// ── arguments ──

private string typeName(Json v)
{
    final switch (v.type)
    {
    case Json.Type.undefined: return "undefined";
    case Json.Type.null_: return "null";
    case Json.Type.bool_: return "boolean";
    case Json.Type.int_, Json.Type.bigInt, Json.Type.float_: return "number";
    case Json.Type.string: return "string";
    case Json.Type.array: return "array";
    case Json.Type.object: return "object";
    }
}

private enum isNullable(T) = is(T : Nullable!U, U) || is(T : Change!U, U);

/**
 * A value of `T` from what the caller sent. Problems are added to `issues` as "path: what is wrong", and
 * the value's initial state stands in for whatever could not be read.
 */
T decode(T)(Json v, string path, ref string[] issues, bool strict = false)
{
    void wrong(string expected)
    {
        issues ~= (path.length ? path : "(root)") ~ ": Invalid input: expected " ~ expected ~ ", received " ~ typeName(v);
    }

    static if (is(T == Json)) return v;
    else static if (is(T : Change!U, U))
    {
        // Left out: no change. Null: back to the default. Anything else: the new value.
        if (v.type == Json.Type.undefined) return T.init;
        if (v.type == Json.Type.null_) return T.reset;
        return T.set(decode!U(v, path, issues, strict));
    }
    else static if (is(T : Nullable!U, U))
    {
        if (v.type == Json.Type.undefined) return T.init;
        return T(decode!U(v, path, issues, strict));
    }
    else static if (is(T == RefArg))
    {
        if (v.type == Json.Type.string) return RefArg(v.get!string);
        if (v.type == Json.Type.int_) return RefArg(v.get!long.to!string);
        issues ~= (path.length ? path : "(root)") ~ ": Invalid input";
        return T.init;
    }
    else static if (is(T == Choice))
    {
        if (v.type == Json.Type.string) return Choice(v.get!string);
        const parts = v;
        if (v.type == Json.Type.object && v.length == 2 && parts["label"].type == Json.Type.string && parts["description"].type == Json.Type.string)
            return Choice(parts["label"].get!string ~ ": " ~ parts["description"].get!string);
        wrong("string");
        return T.init;
    }
    else static if (is(T == enum))
    {
        if (v.type == Json.Type.string)
            foreach (m; EnumMembers!T)
                if (cast(OriginalType!T) m == v.get!string) return m;
        // Whatever was sent instead, the answer is the choices there are.
        enum choices = [EnumMembers!T].map!(m => `"` ~ cast(OriginalType!T) m ~ `"`).join("|");
        issues ~= (path.length ? path : "(root)") ~ ([EnumMembers!T].length == 1 ? ": Invalid input: expected " : ": Invalid option: expected one of ") ~ choices;
        return T.init;
    }
    else static if (is(T == bool))
    {
        if (v.type != Json.Type.bool_)
        {
            wrong("boolean");
            return false;
        }
        return v.get!bool;
    }
    else static if (is(T == long))
    {
        if (v.type == Json.Type.float_ && v.get!double != cast(long) v.get!double)
        {
            issues ~= (path.length ? path : "(root)") ~ ": Invalid input: expected int, received number";
            return 0;
        }
        if (v.type != Json.Type.int_ && v.type != Json.Type.float_)
        {
            wrong("number");
            return 0;
        }
        return v.type == Json.Type.int_ ? v.get!long : cast(long) v.get!double;
    }
    else static if (is(T == double))
    {
        if (v.type != Json.Type.int_ && v.type != Json.Type.float_)
        {
            wrong("number");
            return 0;
        }
        return v.type == Json.Type.int_ ? v.get!long : v.get!double;
    }
    else static if (isSomeString!T)
    {
        if (v.type != Json.Type.string)
        {
            wrong("string");
            return null;
        }
        return v.get!string;
    }
    else static if (isArray!T)
    {
        if (v.type != Json.Type.array)
        {
            wrong("array");
            return null;
        }
        T list;
        foreach (i; 0 .. v.length) list ~= decode!(typeof(T.init[0]))(v[i], (path.length ? path ~ "." : "") ~ i.to!string, issues, strict);
        return list;
    }
    else static if (is(T == struct))
    {
        T result;
        if (v.type != Json.Type.object)
        {
            wrong("object");
            return result;
        }
        string[] known;
        static foreach (field; FieldNameTuple!T)
        {{
            enum name = field[$ - 1] == '_' ? field[0 .. $ - 1] : field;
            known ~= name;
            alias F = typeof(__traits(getMember, T, field));
            // An argument with a default may be left out; so may an optional one.
            static if (hasUDA!(__traits(getMember, T, field), nullable))
            {
                // It has to be given, though it may be given as null.
                static if (is(F : Nullable!N, N))
                {
                    static if (is(N == struct)) enum expected = "object";
                    else static if (isSomeString!N) enum expected = "string";
                    else static if (is(N == bool)) enum expected = "boolean";
                    else static if (isArray!N) enum expected = "array";
                    else enum expected = "number";
                }
                if (v[name].type == Json.Type.undefined) issues ~= (path.length ? path ~ "." : "") ~ name ~ ": Invalid input: expected " ~ expected ~ ", received undefined";
                else if (v[name].type != Json.Type.null_)
                    __traits(getMember, result, field) = decode!F(v[name], (path.length ? path ~ "." : "") ~ name, issues, strict);
            }
            else if (v[name].type != Json.Type.undefined || (!isNullable!F && !hasUDA!(__traits(getMember, T, field), optional)))
                __traits(getMember, result, field) = decode!F(v[name], (path.length ? path ~ "." : "") ~ name, issues, strict);
        }}
        if (strict)
        {
            string[] unknown;
            foreach (string key, _; v)
                if (!known.canFind(key)) unknown ~= `"` ~ key ~ `"`;
            if (unknown.length) issues ~= (path.length ? path : "(root)") ~ (unknown.length == 1 ? ": Unrecognized key: " : ": Unrecognized keys: ") ~ unknown.join(", ");
        }
        return result;
    }
    else static assert(0, "No argument form for " ~ T.stringof);
}

/// A call whose arguments do not fit its tool.
final class BadArguments : HeadcountError
{
    this(string msg)
    {
        super(msg);
    }
}

/// Marks an argument that may be left out, keeping the value its field starts with.
enum optional;

/// The JSON Schema of a type of argument.
Json schemaOf(T)()
{
    static if (is(T == Json)) return Json.emptyObject;
    else static if (is(T : Change!U, U))
    {
        auto schema = schemaOf!U;
        schema["type"] = Json([schema["type"], Json("null")]);
        return schema;
    }
    else static if (is(T : Nullable!U, U)) return schemaOf!U;
    else static if (is(T == RefArg)) return Json(["type": Json([Json("string"), Json("number")])]);
    else static if (is(T == Choice)) return Json(["type": Json("string")]);
    else static if (is(T == enum)) return Json(["type": Json("string"), "enum": Json([EnumMembers!T].map!(m => Json(cast(OriginalType!T) m)).array)]);
    else static if (is(T == bool)) return Json(["type": Json("boolean")]);
    else static if (is(T == long)) return Json(["type": Json("integer")]);
    else static if (is(T == double)) return Json(["type": Json("number")]);
    else static if (isSomeString!T) return Json(["type": Json("string")]);
    else static if (isArray!T) return Json(["type": Json("array"), "items": schemaOf!(typeof(T.init[0]))]);
    else static if (is(T == struct))
    {
        auto properties = Json.emptyObject;
        Json[] required;
        static foreach (field; FieldNameTuple!T)
        {{
            enum name = field[$ - 1] == '_' ? field[0 .. $ - 1] : field;
            alias F = typeof(__traits(getMember, T, field));
            auto property = schemaOf!F;
            static foreach (d; getUDAs!(__traits(getMember, T, field), doc)) property["description"] = d.text;
            static if (hasUDA!(__traits(getMember, T, field), nullable))
            {
                if (property["type"].type == Json.Type.string) property["type"] = Json([property["type"], Json("null")]);
                required ~= Json(name);
            }
            else static if (!isNullable!F && !hasUDA!(__traits(getMember, T, field), optional)) required ~= Json(name);
            properties[name] = property;
        }}
        auto schema = Json(["type": Json("object"), "properties": properties]);
        if (required.length) schema["required"] = Json(required);
        return schema;
    }
    else static assert(0, "No schema for " ~ T.stringof);
}

/**
 * A struct of arguments in one line, those that must be given first: `ticket, state?: open|done, tags?[]`.
 * A question mark is on what may be left out, brackets on a list, braces around the fields of an object.
 */
string signatureOf(T)()
{
    string[] needed, others;
    static foreach (field; FieldNameTuple!T)
    {{
        alias F = typeof(__traits(getMember, T, field));
        enum given = hasUDA!(__traits(getMember, T, field), nullable) || (!isNullable!F && !hasUDA!(__traits(getMember, T, field), optional));
        const said = (field[$ - 1] == '_' ? field[0 .. $ - 1] : field) ~ (given ? "" : "?") ~ formOf!F;
        if (given) needed ~= said;
        else others ~= said;
    }}
    return (needed ~ others).join(", ");
}

// What a signature says of an argument's type, where its name leaves that open.
private string formOf(T)()
{
    static if (is(T : Change!U, U) || is(T : Nullable!U, U)) return formOf!U;
    else static if (is(T == enum)) return ": " ~ [EnumMembers!T].map!(m => cast(string) cast(OriginalType!T) m).join("|");
    else static if (is(T == RefArg) || is(T == Choice) || is(T == Json) || isSomeString!T) return "";
    else static if (isArray!T)
    {
        enum of = formOf!(typeof(T.init[0]));
        return "[" ~ (of.length > 2 && of[0 .. 2] == ": " ? of[2 .. $] : of) ~ "]";
    }
    else static if (is(T == struct)) return "{" ~ signatureOf!T ~ "}";
    else return "";
}

unittest
{
    enum Colour : string { red = "red", green = "green" }

    static struct Inner
    {
        string name;
    }

    static struct Args
    {
        @doc("What it is about") RefArg ticket;
        string text;
        Nullable!long count;
        @optional bool loud = true;
        Colour[] colours;
        Nullable!Inner inner;
        Nullable!string in_; /// a keyword as a name
    }

    string[] issues;
    auto a = decode!Args(Json(["ticket": Json(12), "text": Json("hi"), "colours": Json([Json("green")]), "inner": Json(["name": Json("x")]), "in": Json("y"), "extra": Json(1)]), "", issues);
    assert(!issues.length && a.ticket.id == 12 && a.text == "hi" && a.count.isNull && a.loud && a.colours == [Colour.green] && a.inner.get.name == "x" && a.in_.get == "y");

    decode!Args(Json(["ticket": Json(true), "count": Json("3"), "loud": Json(null), "colours": Json([Json("blue"), Json(1)]), "inner": Json.emptyObject, "extra": Json(1)]), "", issues, true);
    assert(issues == ["ticket: Invalid input", "text: Invalid input: expected string, received undefined", "count: Invalid input: expected number, received string",
        "loud: Invalid input: expected boolean, received null", `colours.0: Invalid option: expected one of "red"|"green"`, `colours.1: Invalid option: expected one of "red"|"green"`,
        "inner.name: Invalid input: expected string, received undefined", `(root): Unrecognized key: "extra"`], issues.join(" / "));

    const schema = schemaOf!Args;
    assert(schema["properties"]["ticket"]["description"] == "What it is about" && schema["properties"]["count"]["type"] == "integer"
        && schema["properties"]["colours"]["items"]["enum"].length == 2 && schema["properties"]["in"]["type"] == "string"
        && schema["required"].length == 3 && schema["properties"]["inner"]["required"][0] == "name");
    assert(signatureOf!Args == "ticket, text, colours[red|green], count?, loud?, inner?{name}, in?", signatureOf!Args);
}
