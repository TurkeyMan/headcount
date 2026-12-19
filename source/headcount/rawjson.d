/**
 * JSON read in place. A `Raw` is a slice of JSON text holding one value; its members and elements are slices of
 * the same text, found by scanning when asked for. Nothing is copied or built, an object's members keep their
 * order, and a value can be written back out exactly as it was read. This is what a session record needs: its
 * lines are megabytes of other programs' JSON, most of it passed through untouched.
 */
module headcount.rawjson;

import std.conv : to;

/// The kinds of JSON value.
enum Kind
{
    none, /// no value: a member that is not there, or text that is not JSON
    null_,
    boolean,
    number,
    string_,
    array,
    object,
}

struct Raw
{
    string text; /// exactly one value, without surrounding space; empty for none

    /// Read one value from a text, which must hold nothing else but space. Text that is not JSON gives none.
    static Raw parse(string text)
    {
        size_t at = skipSpace(text, 0);
        const start = at;
        if (!skipValue(text, at) || skipSpace(text, at) != text.length) return Raw.init;
        return Raw(text[start .. at]);
    }

    Kind kind() const
    {
        if (!text.length) return Kind.none;
        switch (text[0])
        {
        case '{': return Kind.object;
        case '[': return Kind.array;
        case '"': return Kind.string_;
        case 't', 'f': return Kind.boolean;
        case 'n': return Kind.null_;
        default: return Kind.number;
        }
    }

    bool exists() const => text.length != 0;
    bool isObject() const => kind == Kind.object;
    bool isArray() const => kind == Kind.array;
    bool isString() const => kind == Kind.string_;

    /// Whether this is a value JavaScript takes for true: anything but null, false, 0, "" and nothing at all.
    bool truthy() const
    {
        final switch (kind)
        {
        case Kind.none, Kind.null_: return false;
        case Kind.boolean: return text == "true";
        case Kind.number: return number != 0;
        case Kind.string_: return text.length > 2;
        case Kind.array, Kind.object: return true;
        }
    }

    /// The text of a string value, decoded; `otherwise` for any other value.
    string str(string otherwise = null) const
    {
        return kind == Kind.string_ ? decode(text) : otherwise;
    }

    /// A number; `otherwise` for any other value.
    double number(double otherwise = 0) const
    {
        if (kind != Kind.number) return otherwise;
        try return text.to!double;
        catch (Exception) return otherwise;
    }

    /// A whole number; `otherwise` for anything else.
    long integer(long otherwise = 0) const
    {
        if (kind != Kind.number) return otherwise;
        try return text.to!long;
        catch (Exception) return cast(long) number(otherwise);
    }

    /// The member of an object with this name: the last, if it is there more than once. None when this is no object or has no such member.
    Raw opIndex(string name) const
    {
        Raw found;
        foreach (key, value; members)
            if (key == name) found = value;
        return found;
    }

    /// The members of an object in the order written; nothing for any other value.
    auto members() const
    {
        static struct Members
        {
            string text;

            int opApply(scope int delegate(string key, Raw value) each) const
            {
                size_t at = 1;
                while (true)
                {
                    at = skipSpace(text, at);
                    if (at >= text.length || text[at] != '"') return 0;
                    const keyStart = at;
                    skipValue(text, at);
                    const key = decode(text[keyStart .. at]);
                    at = skipSpace(text, at) + 1; // the colon
                    at = skipSpace(text, at);
                    const start = at;
                    skipValue(text, at);
                    if (auto stop = each(key, Raw(text[start .. at]))) return stop;
                    at = skipSpace(text, at);
                    if (at >= text.length || text[at] != ',') return 0;
                    at++;
                }
            }
        }

        return Members(kind == Kind.object ? text : null);
    }

    /// The elements of an array in order; nothing for any other value.
    auto elements() const
    {
        static struct Elements
        {
            string text;

            int opApply(scope int delegate(Raw value) each) const
            {
                size_t at = 1;
                while (true)
                {
                    at = skipSpace(text, at);
                    if (at >= text.length || text[at] == ']') return 0;
                    const start = at;
                    skipValue(text, at);
                    if (auto stop = each(Raw(text[start .. at]))) return stop;
                    at = skipSpace(text, at);
                    if (at >= text.length || text[at] != ',') return 0;
                    at++;
                }
            }
        }

        return Elements(kind == Kind.array ? text : null);
    }

    /// The elements of an array, gathered.
    Raw[] array() const
    {
        Raw[] all;
        foreach (value; elements) all ~= value;
        return all;
    }
}

/// A text as a JSON string, written as JavaScript's JSON.stringify writes it.
string quoted(string s)
{
    import std.array : appender;
    import std.format : format;

    auto o = appender!string;
    o ~= '"';
    size_t plain;
    foreach (i, char c; s)
    {
        string escape;
        switch (c)
        {
        case '"': escape = `\"`; break;
        case '\\': escape = `\\`; break;
        case '\n': escape = `\n`; break;
        case '\r': escape = `\r`; break;
        case '\t': escape = `\t`; break;
        case '\b': escape = `\b`; break;
        case '\f': escape = `\f`; break;
        default:
            if (c < 0x20) escape = format(`\u%04x`, cast(uint) c);
        }
        if (escape is null) continue;
        o ~= s[plain .. i];
        o ~= escape;
        plain = i + 1;
    }
    o ~= s[plain .. $];
    o ~= '"';
    return o[];
}

private:

size_t skipSpace(string text, size_t at)
{
    while (at < text.length && (text[at] == ' ' || text[at] == '\n' || text[at] == '\r' || text[at] == '\t')) at++;
    return at;
}

// Step over the value starting at `at`. False when the text is not a value; `at` is then wherever the trouble was.
bool skipValue(string text, ref size_t at)
{
    if (at >= text.length) return false;
    switch (text[at])
    {
    case '"':
        for (at++; at < text.length; at++)
        {
            if (text[at] == '\\') at++;
            else if (text[at] == '"')
            {
                at++;
                return true;
            }
        }
        return false;
    case '{', '[':
        const close = text[at] == '{' ? '}' : ']';
        const object = text[at] == '{';
        at = skipSpace(text, at + 1);
        if (at < text.length && text[at] == close)
        {
            at++;
            return true;
        }
        while (true)
        {
            if (object)
            {
                at = skipSpace(text, at);
                if (at >= text.length || text[at] != '"' || !skipValue(text, at)) return false;
                at = skipSpace(text, at);
                if (at >= text.length || text[at] != ':') return false;
                at++;
            }
            at = skipSpace(text, at);
            if (!skipValue(text, at)) return false;
            at = skipSpace(text, at);
            if (at >= text.length) return false;
            if (text[at] == close)
            {
                at++;
                return true;
            }
            if (text[at] != ',') return false;
            at++;
        }
    case 't': return word(text, at, "true");
    case 'f': return word(text, at, "false");
    case 'n': return word(text, at, "null");
    default:
        const start = at;
        while (at < text.length && (text[at] == '-' || text[at] == '+' || text[at] == '.' || text[at] == 'e' || text[at] == 'E' || (text[at] >= '0' && text[at] <= '9'))) at++;
        return at > start;
    }
}

bool word(string text, ref size_t at, string w)
{
    if (text.length - at < w.length || text[at .. at + w.length] != w) return false;
    at += w.length;
    return true;
}

// The text a JSON string stands for. One with no escapes is returned as a slice of the text it came from.
string decode(string literal)
{
    import std.array : appender;
    import std.string : indexOf;
    import std.utf : encode;

    const inner = literal[1 .. $ - 1];
    if (inner.indexOf('\\') < 0) return inner;
    auto o = appender!string;
    for (size_t i = 0; i < inner.length; i++)
    {
        if (inner[i] != '\\' || i + 1 >= inner.length)
        {
            o ~= inner[i];
            continue;
        }
        switch (inner[++i])
        {
        case 'n': o ~= '\n'; break;
        case 'r': o ~= '\r'; break;
        case 't': o ~= '\t'; break;
        case 'b': o ~= '\b'; break;
        case 'f': o ~= '\f'; break;
        case 'u':
            uint unit = hex4(inner, i + 1);
            i += 4;
            // Two escapes may together stand for one character beyond the first 65536.
            if (unit >= 0xD800 && unit < 0xDC00 && i + 6 < inner.length + 0 && inner[i + 1] == '\\' && inner[i + 2] == 'u')
            {
                const low = hex4(inner, i + 3);
                if (low >= 0xDC00 && low < 0xE000)
                {
                    unit = 0x10000 + ((unit - 0xD800) << 10) + (low - 0xDC00);
                    i += 6;
                }
            }
            // Half of such a pair on its own stands for no character: the mark for one that cannot be shown takes its place.
            if (unit >= 0xD800 && unit < 0xE000) unit = 0xFFFD;
            char[4] buffer;
            o ~= buffer[0 .. encode(buffer, cast(dchar) unit)];
            break;
        default: o ~= inner[i];
        }
    }
    return o[];
}

uint hex4(string s, size_t at)
{
    uint value;
    foreach (k; 0 .. 4)
    {
        if (at + k >= s.length) return 0xFFFD;
        const c = s[at + k];
        value = value * 16 + (c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : 0);
    }
    return value;
}

unittest
{
    const line = `{"seq":3,"at":"2026-12-21T10:00:00.000Z","src":"claude","nid":"n-1","e":{"type":"assistant","message":{"content":[{"type":"text","text":"Hi \"you\"\né😀"},`
        ~ `{"type":"tool_use","id":"t1","name":"Bash","input":{"z":1,"a":[true,null,-2.5e3]}}]},"isMeta":false}}`;
    const l = Raw.parse(line);
    assert(l.isObject && l["seq"].integer == 3 && l["src"].str == "claude" && !l["sub"].exists && l["sub"].str("none") == "none");
    const blocks = l["e"]["message"]["content"].array;
    assert(blocks.length == 2 && blocks[0]["text"].str == "Hi \"you\"\né😀");
    // A value comes back out as written, its members in their order.
    assert(blocks[1]["input"].text == `{"z":1,"a":[true,null,-2.5e3]}` && blocks[1]["input"]["a"].array[2].number == -2500);
    string[] keys;
    foreach (key, value; l["e"].members) keys ~= key;
    assert(keys == ["type", "message", "isMeta"]);
    assert(!l["e"]["isMeta"].truthy && l["e"]["type"].truthy && !l["e"]["missing"].truthy && !Raw.parse(`""`).truthy && Raw.parse(" [ ] ").truthy && !Raw.parse("0").truthy);

    // Text that is not one whole value is none.
    foreach (bad; [``, `{"a":1`, `{"a":1} x`, `{"a" 1}`, `[1,]`, `"open`, `nul`])
        assert(!Raw.parse(bad).exists, bad);
    assert(Raw.parse(" {\"a\" : [ 1 , 2 ] }\n")["a"].array.length == 2);
    assert(Raw.parse(`{"a":1,"a":2}`)["a"].integer == 2);

    assert(quoted("a\"b\\c\n\t\u0001é") == `"a\"b\\c\n\t\u0001é"` && Raw.parse(quoted("line\r\n\"q\"")).str == "line\r\n\"q\"");
    assert(Raw.parse(`"\ud83d alone"`).str == "� alone");
}
