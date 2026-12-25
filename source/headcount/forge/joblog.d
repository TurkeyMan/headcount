/**
 * The part of a build job's log that shows why it failed.
 *
 * A log can be very long, and its end is often the tidying after the failure. It is taken as it arrives and
 * only the lines that may be shown are held: those of the step that failed, up to the last error it reported.
 * What looks like a secret is masked in whatever is shown. A forge masks only the secrets it was told of.
 */
module headcount.forge.joblog;

import std.algorithm : min;
import std.array : join;

/// The most lines one excerpt may have, the most characters, and the most of one line.
enum MOST_LINES = 1000, MOST_TEXT = 30_000, LINE_SHOWN = 1000;

// As much of a line as is looked at.
private enum LINE_HELD = 16 * 1024;

/// What part of a log to show.
struct LogPart
{
    string from, to; /// the lines of this time, as the forge writes one; empty where that end is open
    long line; /// from this line on instead, whatever its time; zero for none
    size_t lines = 200; /// at most so many
}

/// What was found of it.
struct Excerpt
{
    long first, last; /// its lines, counted from one; zero when it has none
    long total; /// the lines of the whole log, or as far as it was read
    bool placed; /// it is from the time asked for, or from the line
    bool error; /// it ends at the last error reported there
    bool earlier; /// what belongs to the part goes on before it, but was too much
    string text;
}

// A number of lines, the latest of those put in. Their room is used again, so that a long log costs no more than a short one.
private struct Latest
{
    private static struct Line
    {
        long number;
        char[] text;
    }

    private Line[] lines;
    private size_t most, start, count;
    private long before; // lines put in that are no longer held

    this(size_t most)
    {
        this.most = most;
    }

    void put(long number, const(char)[] text)
    {
        if (count == most)
        {
            start = (start + 1) % most;
            count--;
            before++;
        }
        const at = (start + count) % most;
        if (at == lines.length) lines ~= Line.init;
        auto room = lines[at].text;
        room.length = 0;
        room.assumeSafeAppend();
        room ~= text;
        lines[at] = Line(number, room);
        count++;
    }

    ref const(Line) opIndex(size_t i) const => lines[(start + i) % most];

    // Everything here comes after everything there.
    void moveTo(ref Latest other)
    {
        // Lines this one let go of are between the two, so nothing held there is the latest any more.
        if (before)
        {
            other.before += other.count + before;
            other.start = other.count = 0;
        }
        foreach (i; 0 .. count) other.put(this[i].number, this[i].text);
        start = count = 0;
        before = 0;
    }
}

// The lines of one stretch of a log, up to the last error reported in it.
private struct Stretch
{
    Latest upToError, since;
    bool error;

    this(size_t most)
    {
        upToError = Latest(most);
        since = Latest(most);
    }

    void put(long number, const(char)[] text, bool isError)
    {
        since.put(number, text);
        if (!isError) return;
        since.moveTo(upToError);
        error = true;
    }

    ref const(Latest) found() const return => error ? upToError : since;
}

// A log is looked at by its bytes: a piece of it may begin or end within a character, and nothing says that it is valid text.
private bool begins(const(char)[] text, string with_) => text.length >= with_.length && text[0 .. with_.length] == with_;

private bool holds(const(char)[] text, string what)
{
    import std.algorithm : canFind;
    import std.string : representation;

    return text.representation.canFind(what.representation);
}

private ptrdiff_t lastOf(const(char)[] text, char c)
{
    foreach_reverse (i, x; cast(const(ubyte)[]) text)
        if (x == c) return i;
    return -1;
}

/// Reads a log as it arrives and keeps the part asked for.
struct LogReader
{
    private LogPart part;
    private Stretch asked, whole;
    private char[] line; // the line being read, as far as it has come
    private bool long_; // more of it came than is held
    private bool inKey;
    private long number;

    this(LogPart part)
    {
        part.lines = min(part.lines, MOST_LINES);
        this.part = part;
        asked = Stretch(part.lines);
        whole = Stretch(part.lines);
    }

    /// The next bytes of the log.
    void put(const(ubyte)[] bytes)
    {
        import std.algorithm : countUntil;

        while (bytes.length)
        {
            const end = bytes.countUntil(cast(ubyte) '\n');
            auto more = cast(const(char)[]) (end < 0 ? bytes : bytes[0 .. end]);
            const room = LINE_HELD - line.length;
            if (more.length > room)
            {
                more = more[0 .. room];
                long_ = true;
            }
            line ~= more;
            if (end < 0) return;
            finish();
            bytes = bytes[end + 1 .. $];
        }
    }

    private void finish()
    {
        number++;
        const(char)[] text = line;
        if (number == 1 && text.begins("\uFEFF")) text = text["\uFEFF".length .. $];
        while (text.length && text[$ - 1] == '\r') text = text[0 .. $ - 1];
        // Where a line was cut, a secret may have been cut in two and would no longer be known for one.
        if (long_)
        {
            const space = text.lastOf(' ');
            text = space < 0 ? null : text[0 .. space];
        }
        const(char)[] when;
        if (text.length > 20 && text[4] == '-' && text[10] == 'T' && text[13] == ':')
        {
            const z = text[0 .. min($, 40)].lastOf('Z');
            if (z >= 19 && (z + 1 == text.length || text[z + 1] == ' '))
            {
                when = text[0 .. 19];
                text = text[min(z + 2, $) .. $];
            }
        }
        // The lines of a private key say nothing of what they are.
        if (inKey || (text.holds("-----BEGIN ") && text.holds("PRIVATE KEY")))
        {
            inKey = !text.holds("-----END ");
            text = "[masked]";
        }
        const isError = text.begins("##[error]");
        if (part.line)
        {
            if (number >= part.line && number - part.line < part.lines) asked.put(number, text, false);
        }
        else
        {
            whole.put(number, text, isError);
            if ((part.from.length || part.to.length) && when.length && (part.from.length < 19 || when >= part.from[0 .. 19]) && (part.to.length < 19 || when <= part.to[0 .. 19]))
                asked.put(number, text, isError);
        }
        line.length = 0;
        line.assumeSafeAppend();
        long_ = false;
    }

    /// What was found, once the log has come to its end or no more of it is wanted.
    Excerpt done()
    {
        if (line.length) finish();
        Excerpt e = {total: number, placed: part.line || asked.found.count};
        const chosen = e.placed ? &asked : &whole;
        const lines = &chosen.found();
        e.error = chosen.error;
        e.earlier = lines.before > 0;
        if (!lines.count) return e;
        // From a line on, the first are shown; otherwise the last, since a failure is told of where it ends.
        string[] shown;
        size_t size;
        foreach (i; 0 .. lines.count)
        {
            const at = part.line ? i : lines.count - 1 - i;
            auto text = clean((*lines)[at].text);
            if (size + text.length + 1 > MOST_TEXT)
            {
                if (!part.line) e.earlier = true;
                break;
            }
            size += text.length + 1;
            shown ~= text;
            if (!e.first || (*lines)[at].number < e.first) e.first = (*lines)[at].number;
            if ((*lines)[at].number > e.last) e.last = (*lines)[at].number;
        }
        if (!part.line)
        {
            import std.algorithm : reverse;

            shown.reverse();
        }
        e.text = shown.join("\n");
        return e;
    }
}

// A line as it is shown: valid text without colours and other controls, its secrets masked, and only so much of it.
private string clean(const(char)[] line)
{
    import std.array : appender;
    import std.conv : to;
    import std.regex : regex, replaceAll;
    import std.utf : byDchar;

    static colours = regex(`\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)`);
    auto o = appender!string;
    foreach (dchar c; line.byDchar)
        if (c == '\t' || c == 0x1b || c == 0x07 || (c >= 0x20 && c != 0x7f && !(c >= 0x80 && c < 0xa0) && !(c >= 0x202a && c <= 0x202e) && !(c >= 0x2066 && c <= 0x2069))) o ~= c;
    auto text = maskSecrets(o.data.replaceAll(colours, ""));
    auto plain = appender!string;
    size_t count;
    foreach (dchar c; text)
    {
        if (c == 0x1b || c == 0x07) continue;
        if (count++ == LINE_SHOWN) return plain.data ~ " … (line cut)";
        plain ~= c;
    }
    return plain.data;
}

/// A text with whatever looks like a secret in it masked. It knows them by their form or by what stands before them, so it cannot know every one.
string maskSecrets(string text)
{
    import std.regex : Regex, regex, replaceAll;

    static struct Rule
    {
        Regex!char form;
        string to;
    }

    static Rule[] rules;
    if (!rules.length)
        rules = [
            // Tokens that say what they are.
            Rule(regex(`\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_\w{20,}|glpat-[\w-]{16,}|xox[abeoprs]-[\w-]{10,}|sk-[\w-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[\w-]{30,}`
                ~ `|npm_[A-Za-z0-9]{30,}|pypi-[\w-]{30,}|eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*)`), "[masked]"),
            // Who signs in, in a link.
            Rule(regex(`(://)(?:[^\s/@:"']*:[^\s/@"']+|[^\s/@:"']{16,})@`), "$1[masked]@"),
            // What signs a link.
            Rule(regex(`([?&](?:sig|signature|x-amz-signature|x-amz-credential|x-amz-security-token|access_token|token|key|code)=)[^&\s"']+`, "i"), "$1[masked]"),
            Rule(regex(`((?:authorization|x-api-key|cookie)["']?\s*[:=]\s*["']?)[^"']+`, "i"), "$1[masked]"),
            Rule(regex(`\b((?:bearer|basic)\s+)[\w.~+/-]{12,}=*`, "i"), "$1[masked]"),
            // What stands after a name for one. A token or a key is also a word of compilers, so those must look the part.
            Rule(regex(`([\w-]*(?:password|passwd|pwd|passphrase|secret)[\w-]*["']?\s*[:=]\s*["']?)[^\s"',;]{3,}`, "i"), "$1[masked]"),
            Rule(regex(`([\w-]*(?:token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?)[\w-]*["']?\s*[:=]\s*["']?)[^\s"',;]{12,}`, "i"), "$1[masked]"),
        ];
    foreach (ref r; rules) text = text.replaceAll(r.form, r.to);
    return text;
}

unittest
{
    assert(maskSecrets("push with ghp_0123456789abcdefABCD done") == "push with [masked] done");
    assert(maskSecrets("https://bot:hunter2@forge.test/a.git and https://forge.test/a?sig=abc%2F&x=1") == "https://[masked]@forge.test/a.git and https://forge.test/a?sig=[masked]&x=1");
    assert(maskSecrets("Authorization: Bearer abc.def") == "Authorization: [masked]" && maskSecrets(`curl -H "authorization: token xyz" https://a`) == `curl -H "authorization: [masked]" https://a`);
    assert(maskSecrets("DB_PASSWORD=pw1 API_KEY='0123456789abcdef'") == "DB_PASSWORD=[masked] API_KEY='[masked]'");
    assert(maskSecrets("key eyJhbGciOiJI.eyJzdWIiOiIx.c2ln") == "key [masked]");
    // What a compiler says stays as it is, and so does what is masked already.
    foreach (plain; ["a.d(3): Error: found end of file when expecting token: ;", "unexpected token: identifier", "Error: undefined identifier `password`", "TOKEN: ***",
        "git@github.com:acme/app.git", "https://github.com/acme/app/pull/4"])
        assert(maskSecrets(plain) == plain, maskSecrets(plain));
}

unittest
{
    import std.conv : to;

    static Excerpt read(string log, LogPart part, size_t piece = 7)
    {
        auto r = LogReader(part);
        auto bytes = cast(const(ubyte)[]) log;
        while (bytes.length)
        {
            const n = min(piece, bytes.length);
            r.put(bytes[0 .. n]);
            bytes = bytes[n .. $];
        }
        return r.done();
    }

    enum LOG = "\uFEFF2026-12-22T00:00:01.1234567Z Set up\r\n" ~ "2026-12-22T00:00:05.0000000Z ##[group]Run make\r\n" ~ "2026-12-22T00:00:06.0000000Z \x1b[31ma.d(3): Error\x1b[0m\r\n"
        ~ "2026-12-22T00:00:07.0000000Z ##[error]Process completed with exit code 1.\r\n" ~ "2026-12-22T00:00:07.5000000Z ##[group]Run tidy\r\n"
        ~ "2026-12-22T00:00:09.0000000Z ##[error]Nothing to tidy\r\n" ~ "2026-12-22T00:00:10.0000000Z Goodbye";
    enum STEP = LogPart("2026-12-22T00:00:05Z", "2026-12-22T00:00:07Z");

    // The failed step's lines up to its error, without what came after in the same second, however the bytes arrive.
    foreach (piece; [1, 7, 4096])
    {
        const e = read(LOG, STEP, piece);
        assert(e.text == "##[group]Run make\na.d(3): Error\n##[error]Process completed with exit code 1." && e.first == 2 && e.last == 4 && e.total == 7 && e.placed && e.error && !e.earlier,
            e.to!string);
    }
    // Of a long step, the last lines before the error; more is said to come before.
    LogPart two = STEP;
    two.lines = 2;
    auto e = read(LOG, two);
    assert(e.first == 3 && e.last == 4 && e.earlier, e.to!string);
    // Where no line is of that time, or no step failed, the last error of the whole log; with none, its end.
    e = read(LOG, LogPart("2027-01-01T00:00:00Z", "2027-01-01T00:00:01Z"));
    assert(!e.placed && e.error && e.last == 6 && e.first == 1);
    e = read("one\ntwo\n", LogPart.init);
    assert(!e.error && e.text == "one\ntwo" && e.total == 2);
    assert(read("", LogPart.init) == Excerpt.init);
    // From a line on, the lines as they come.
    e = read(LOG, LogPart(null, null, 5, 2));
    assert(e.first == 5 && e.last == 6 && e.text == "##[group]Run tidy\n##[error]Nothing to tidy" && e.placed && !e.error, e.to!string);
    assert(!read(LOG, LogPart(null, null, 50)).first);

    // A log far longer than what is held: the lines just before the last error, whatever errors came long before it.
    string many;
    foreach (i; 1 .. 5001) many ~= (i == 10 || i == 4000 ? "##[error]" : "line ") ~ i.to!string ~ "\n";
    e = read(many, LogPart(null, null, 0, 3), 1000);
    assert(e.text == "line 3998\nline 3999\n##[error]4000" && e.first == 3998 && e.earlier && e.total == 5000, e.to!string);
    e = read(many, LogPart(null, null, 0, 5000), 1000);
    assert(e.last == 4000 && e.first == 3001 && e.earlier, e.to!string);

    // What is not text does no harm.
    assert(read("caf\xC3\xA9 \xFF\n\xE2\x82", LogPart.init, 1).text == "caf\u00E9 \uFFFD\n\uFFFD");

    // A key is masked over all of its lines; a line too long to judge whole is cut where no secret can be cut in two.
    e = read("a\n-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----\nb\n", LogPart.init);
    assert(e.text == "a\n[masked]\n[masked]\n[masked]\nb");
    string wide = "x ";
    foreach (i; 0 .. 2000) wide ~= "0123456789";
    assert(read(wide ~ "\nend", LogPart.init, 4096).text == "x\nend");
    e = read("ab " ~ wide[2 .. 1500], LogPart.init);
    assert(e.text.length == 1000 + " … (line cut)".length, e.text);
}
