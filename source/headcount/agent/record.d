/**
 * What a session's record holds, and the one history every backend's entries are read as.
 *
 * A record line carries an entry exactly as its backend wrote it. What can be seen of it — what was said, which
 * tools were called and what they returned — is the same whichever backend ran: a list of `Turnlet`s. Each
 * backend reads its own entries into that list (`AgentBackend.visible`); everything else works from the list.
 */
module headcount.agent.record;

import std.algorithm : canFind, map;
import std.array : array, join;
import std.conv : to;

import headcount.company.types : jsLength, jsSlice;
import headcount.rawjson : Kind, quoted, Raw;

/// One line of a record.
struct RecordLine
{
    long seq; /// goes up by one with every line of the record
    string at;
    string src; /// the backend whose entry this is, or "harness" for a marker of the host's own
    string nid; /// the backend's own session the entry belongs to; a run of lines with one is a segment
    string sub; /// the subagent transcript it belongs to, if any
    bool inherited; /// history a forked session brought with it
    Raw e; /// the entry
    string raw; /// the line as stored
}

/// One visible step of a session.
struct Turnlet
{
    enum Kind
    {
        text,
        call,
        result,
        marker, /// something the host did, shown where it happened; never part of what a model is given
    }

    string role; /// "user" or "assistant" for text, "assistant" for a call, "tool" for a result, "host" for a marker
    Kind kind;
    string id, name; /// of a call and its result; a marker's name is its type
    string content; /// the text said, the call's input, the result's output, or the marker as its entry holds it
    /// Which entry of the record it was read from, where a text given to the backend can later be looked for; empty for the rest. Not part of what the step is.
    string origin;

    bool opEquals(const Turnlet other) const => role == other.role && kind == other.kind && id == other.id && name == other.name && content == other.content;
    size_t toHash() const nothrow @safe => hashOf(content, hashOf(id, hashOf(role)));

    /// The same step, known to have been read from an entry.
    Turnlet from(string origin) => Turnlet(role, kind, id, name, content, origin);

    static Turnlet said(string role, string text) => Turnlet(role, Kind.text, null, null, text);
    static Turnlet call(string id, string name, string input) => Turnlet("assistant", Kind.call, id, name, input);
    static Turnlet result(string id, string name, string output) => Turnlet("tool", Kind.result, id, name, output);
    static Turnlet marker(const Raw entry) => Turnlet("host", Kind.marker, null, entry["type"].str, entry.text);

    /// What a reader is shown of the step.
    string text() const => kind == Kind.marker ? Raw.parse(content)["text"].str : content;

    /// The step as a record line's entry holds it.
    string json() const
    {
        final switch (kind)
        {
        case Kind.text: return `{"role":` ~ quoted(role) ~ `,"kind":"text","text":` ~ quoted(content) ~ "}";
        case Kind.call: return `{"role":"assistant","kind":"call","id":` ~ quoted(id) ~ `,"name":` ~ quoted(name) ~ `,"input":` ~ quoted(content) ~ "}";
        case Kind.result: return `{"role":"tool","kind":"result","id":` ~ quoted(id) ~ `,"name":` ~ quoted(name) ~ `,"output":` ~ quoted(content) ~ "}";
        case Kind.marker: return content;
        }
    }
}

/// The marker that says a backend's client changed the model of a session by itself.
enum MODEL_MOVED = "model_moved";

/// The marker that says all is in that a session's client wrote up to the end of a turn.
enum TURN_ENDED = "turn_ended";

/// The backend session among whose entries a marker of the host's own is shown; null for any other line. One that names an entry in `before` stands before that one.
string shownIn(const RecordLine l) => l.src == "harness" && l.e["type"].str == MODEL_MOVED && l.e["nid"].str.length ? l.e["nid"].str : null;

/**
 * What the host knew of a session's record when it sent its backend a text: the backend's own session, how many of
 * that session's entries the record held, and the record's last line. The text's entry can only come after these.
 */
struct Sending
{
    string nid;
    long held;
    long seq;
    string text;
}

/// A text's hash, as the place of a delivery holds it.
string textSha(string text)
{
    import std.base64 : Base64URLNoPadding;
    import std.digest.sha : sha256Of;

    return Base64URLNoPadding.encode(sha256Of(text)).idup;
}

/// The text of a message's content, whichever way its backend holds it: a string, or blocks of text and images. Anything else is given as its JSON.
string asText(Raw content)
{
    final switch (content.kind)
    {
    case Kind.none, Kind.null_: return "";
    case Kind.string_: return content.str;
    case Kind.boolean, Kind.number, Kind.object: return content.text;
    case Kind.array:
        string[] parts;
        foreach (block; content.elements)
        {
            string part;
            if (block.isString) part = block.str;
            else
            {
                const type = block["type"].str;
                if (type == "text" || type == "input_text" || type == "output_text") part = block["text"].str;
                else if (type == "image" || type == "input_image") part = "[image]";
            }
            if (part.length) parts ~= part;
        }
        return parts.join("\n");
    }
}

/// How much of one tool result is carried into another backend's session.
enum RESULT_CAP = 12_000;

/// A text cut to a length, saying how much was left off.
string capped(string s, size_t most = RESULT_CAP)
{
    const length = s.jsLength;
    return length > most ? s.jsSlice(most) ~ "\n[… " ~ (length - most).to!string ~ " more characters not carried over]" : s;
}

/// A text cut to a length out of its middle. What a command prints says what it was at the start and how it went at the end.
string cappedInside(string s, size_t most = RESULT_CAP)
{
    const length = s.jsLength;
    if (length <= most) return s;
    const head = most / 2, tail = most - head;
    return s.jsSlice(head) ~ "\n[… " ~ (length - most).to!string ~ " characters from here not carried over …]\n" ~ s[s.jsSlice(length - tail).length .. $];
}

/// One side's part of a dialogue.
struct Spoken
{
    string role; /// "user" or "assistant"
    string text;
}

/**
 * A history as plain dialogue, for a backend other than the one that ran it: text as it was, tool calls and
 * results written out, since a real call to a tool the new backend lacks would only confuse it. What one side
 * said in a row is merged, so the dialogue alternates and starts with the user.
 */
Spoken[] asDialogue(const Turnlet[] history)
{
    Spoken[] said;
    void say(string role, string text)
    {
        if (said.length && said[$ - 1].role == role) said[$ - 1].text ~= "\n\n" ~ text;
        else said ~= Spoken(role, text);
    }

    foreach (t; history)
        final switch (t.kind)
        {
        case Turnlet.Kind.text: say(t.role, t.content); break;
        case Turnlet.Kind.call: say("assistant", "[called " ~ t.name ~ " " ~ cappedInside(t.content, 4000) ~ "]"); break;
        case Turnlet.Kind.result: say("user", "[result of " ~ t.name ~ "]\n" ~ cappedInside(t.content)); break;
        case Turnlet.Kind.marker: break;
        }
    if (said.length && said[0].role == "assistant") said = Spoken("user", "(Earlier history begins here.)") ~ said;
    return said;
}

/// How much recorded history a session written out for another backend begins with, in characters. It leaves a model with the
/// smallest context in use room to work, even where a token is no more than three characters.
enum TRANSPLANT_CAP = 400_000;

/**
 * A dialogue cut to a length. Its opening stays, which is the brief, or the summary of what was compacted before it, and
 * so do the latest exchanges; what is left out between them is said there.
 */
Spoken[] fitted(Spoken[] said, size_t most = TRANSPLANT_CAP)
{
    import std.algorithm : sum;

    if (said.length < 2 || said.map!(s => s.text.jsLength).sum <= most) return said;
    auto opening = Spoken(said[0].role, cappedInside(said[0].text, most / 8));
    size_t keep = said.length, used = opening.text.jsLength;
    while (keep > 1 && used + said[keep - 1].text.jsLength <= most) used += said[--keep].text.jsLength;
    auto latest = said[keep .. $].dup;
    if (!latest.length)
    {
        latest = [Spoken(said[$ - 1].role, cappedInside(said[$ - 1].text, most - used))];
        keep = said.length - 1;
    }
    const left = keep - 1;
    if (left) opening.text ~= "\n\n[… " ~ left.to!string ~ " message" ~ (left == 1 ? "" : "s") ~ " from here left out for length. Read them with record_read if you need them. …]";
    // The two sides still take turns.
    if (latest[0].role == opening.role)
    {
        opening.text ~= "\n\n" ~ latest[0].text;
        latest = latest[1 .. $];
    }
    return opening ~ latest;
}

/// How much recorded history a first prompt carries, in characters; older exchanges are left to be read from the record.
enum SEED_CAP = 120_000;

/**
 * A history as a framed block of text to put before a new session's first prompt, for a backend that cannot be
 * handed history any other way. The latest exchanges are kept whole up to `most` characters; the reader is told
 * how many older ones were left out and where to read them.
 */
string seedText(const Turnlet[] history, long session, string why, size_t most = SEED_CAP)
{
    auto blocks = asDialogue(history).map!(d => (d.role == "user" ? "User" : "Assistant") ~ ":\n" ~ d.text).array;
    size_t keep = blocks.length, used;
    while (keep > 0 && used + blocks[keep - 1].jsLength + 2 <= most) used += blocks[--keep].jsLength + 2;
    auto kept = blocks[keep .. $];
    if (!kept.length && blocks.length)
    {
        kept = [capped(blocks[$ - 1], most)];
        keep = blocks.length - 1;
    }
    const left = keep ? " The " ~ keep.to!string ~ " oldest exchange" ~ (keep == 1 ? " was" : "s were") ~ " left out for length; read them with record_read (session S-" ~ session.to!string
        ~ ") if you need them." : "";
    return "[Earlier conversation history, " ~ why ~ ". Past tool calls and results are written out as text and earlier reasoning is not included." ~ left ~ "]\n\n"
        ~ "<earlier-history>\n" ~ kept.join("\n\n") ~ "\n</earlier-history>\n\n[End of earlier history. The current message follows.]\n\n";
}

/// A page of a history.
struct Page
{
    size_t total; /// the steps there are, after any search
    string[] lines;
}

/**
 * A readable page of a history, each step numbered by its place in the whole. With `find`, only steps holding
 * that text, whatever its case. Without an offset, the last page.
 */
Page page(const Turnlet[] history, long offset = -1, size_t limit = 40, string find = null, size_t width = 1500)
{
    import std.algorithm : max, min;
    import std.uni : toLower;

    static struct Row
    {
        size_t number;
        const(Turnlet) step;
    }

    Row[] rows;
    const wanted = find.toLower;
    foreach (i, t; history)
        if (!wanted.length || t.json.toLower.canFind(wanted)) rows ~= Row(i + 1, t);
    const from = min(rows.length, offset < 0 ? (rows.length > limit ? rows.length - limit : 0) : cast(size_t) offset);
    Page p = {total: rows.length};
    foreach (row; rows[from .. min(rows.length, from + limit)])
    {
        const t = row.step;
        const number = "#" ~ row.number.to!string ~ " ";
        final switch (t.kind)
        {
        case Turnlet.Kind.text: p.lines ~= number ~ t.role ~ ": " ~ capped(t.content, width); break;
        case Turnlet.Kind.call: p.lines ~= number ~ "call " ~ t.name ~ " " ~ capped(t.content, width); break;
        case Turnlet.Kind.result: p.lines ~= number ~ "result " ~ t.name ~ ": " ~ capped(t.content, width); break;
        case Turnlet.Kind.marker: p.lines ~= number ~ "[Host] " ~ capped(t.text, width); break;
        }
    }
    return p;
}

unittest
{
    assert(asText(Raw.parse(`[{"type":"text","text":"a"},"b",{"type":"image"},{"type":"other"},{"type":"text","text":""}]`)) == "a\nb\n[image]");
    assert(asText(Raw.parse(`"plain"`)) == "plain" && asText(Raw.init) == "" && asText(Raw.parse("null")) == "" && asText(Raw.parse(`{"odd":1}`)) == `{"odd":1}`);
    assert(capped("abcdef", 4) == "abcd\n[… 2 more characters not carried over]" && capped("abcd", 4) == "abcd");
    assert(cappedInside("abcdefghij", 4) == "ab\n[… 6 characters from here not carried over …]\nij" && cappedInside("abcd", 4) == "abcd");
    assert(cappedInside("aé" ~ "xxxx" ~ "éb", 4) == "aé\n[… 4 characters from here not carried over …]\néb");

    // A long dialogue keeps its opening and its latest, and the sides still take turns.
    Spoken[] talk = [Spoken("user", "Brief"), Spoken("assistant", "one--"), Spoken("user", "two--"), Spoken("assistant", "three"), Spoken("user", "four-"), Spoken("assistant", "five-")];
    assert(fitted(talk, 30) == talk);
    enum gap = " from here left out for length. Read them with record_read if you need them. …]";
    auto cut = fitted([Spoken("user", "B"), Spoken("assistant", "one--"), Spoken("user", "two--"), Spoken("assistant", "three"), Spoken("user", "four-"), Spoken("assistant", "five-")], 16);
    assert(cut == [Spoken("user", "B\n\n[… 2 messages" ~ gap), Spoken("assistant", "three"), Spoken("user", "four-"), Spoken("assistant", "five-")]);
    cut = fitted([Spoken("user", "B"), Spoken("assistant", "one--"), Spoken("user", "two--"), Spoken("assistant", "three")], 11);
    assert(cut == [Spoken("user", "B\n\n[… 1 message" ~ gap ~ "\n\ntwo--"), Spoken("assistant", "three")]);
    // Even one message longer than all there is room for is carried in part.
    cut = fitted([Spoken("user", "B"), Spoken("assistant", "abcdefghijklmnop")], 9);
    assert(cut == [Spoken("user", "B"), Spoken("assistant", "abcd\n[… 8 characters from here not carried over …]\nmnop")]);
    // A marker is shown to a reader and is no part of the dialogue.
    const moved = Turnlet.marker(Raw.parse(`{"type":"model_moved","nid":"n","text":"Moved."}`));
    assert(moved.name == MODEL_MOVED && moved.text == "Moved." && !asDialogue([moved]).length && page([moved]).lines == ["#1 [Host] Moved."]);
    assert(Turnlet.call("t1", "Bash", `{"a":1}`).json == `{"role":"assistant","kind":"call","id":"t1","name":"Bash","input":"{\"a\":1}"}`);
    assert(asDialogue([Turnlet.said("assistant", "Hi"), Turnlet.call("1", "ls", "{}"), Turnlet.result("1", "ls", "a")])
        == [Spoken("user", "(Earlier history begins here.)"), Spoken("assistant", "Hi\n\n[called ls {}]"), Spoken("user", "[result of ls]\na")]);
    assert(seedText(null, 3, "x") == "[Earlier conversation history, x. Past tool calls and results are written out as text and earlier reasoning is not included.]\n\n"
        ~ "<earlier-history>\n\n</earlier-history>\n\n[End of earlier history. The current message follows.]\n\n");
}
