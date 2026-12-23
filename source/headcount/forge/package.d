/**
 * Forges: the services that host the company's repositories and their pull requests.
 *
 * `Forge` is what the rest of the server asks of one. Each service is a subclass, and the company holds the
 * ones it uses. Records name a pull request by its link, so a forge is found by the links it recognises.
 */
module headcount.forge;

import std.typecons : Nullable;

/// A forge could not answer. The message is a short reason, fit to show to whoever asked.
class ForgeError : Exception
{
    this(string msg, string file = __FILE__, size_t line = __LINE__)
    {
        super(msg, file, line);
    }
}

enum PullState : string
{
    open = "open",
    closed = "closed",
    merged = "merged",
}

/// Where a pull request stands now.
struct PullHead
{
    string head; /// the commit at the tip of its branch
    PullState state;
}

/// What a link to a pull request or an issue names.
struct Numbered
{
    string repository; /// owner/name, as written
    long number;
}

abstract class Forge
{
    /// The name this forge is stored under.
    abstract string id() const;

    /// The forge's name as shown to people.
    abstract string label() const;

    /// Whether a link names a pull request on this forge.
    abstract bool isPull(string url) const;

    /// What a pull request link names; null when it is not one of this forge's.
    abstract Nullable!Numbered pull(string url) const;

    /// What an issue link names; null when it is not one of this forge's.
    abstract Nullable!Numbered issue(string url) const;

    /// The link to a pull request, and to an issue, of a repository.
    abstract string pullLink(string repository, long number) const;
    /// ditto
    abstract string issueLink(string repository, long number) const;

    /// A repository as a caller names it, by name or by link, reduced to its name.
    abstract string repositoryName(string reference) const;

    /// The pull request links of this forge found in a text, in the order they appear.
    abstract string[] pullsIn(string text) const;

    /// The form a pull request link takes here, to show someone who gave something else.
    abstract string pullForm() const;

    /// The head and state of a pull request, read now. Throws `ForgeError` when it cannot be read.
    abstract PullHead pullHead(string url);
}

/// A forge for tests: it knows the pull requests it is given and nothing else.
version (unittest) final class TestForge : Forge
{
    PullHead[string] pulls;
    string failing; /// a reason to fail every read with

    override string id() const => "test";
    override string label() const => "Test";
    override string pullForm() const => "https://forge.test/<repo>/pull/<n>";

    override bool isPull(string url) const
    {
        import std.algorithm : canFind, startsWith;

        return url.startsWith("https://forge.test/") && url.canFind("/pull/");
    }

    override string[] pullsIn(string text) const
    {
        import std.algorithm : map;
        import std.array : array;
        import std.regex : matchAll, regex;

        return text.matchAll(regex(`https://forge\.test/[\w.-]+/pull/[1-9]\d*`)).map!(m => m.hit.idup).array;
    }

    override Nullable!Numbered pull(string url) const
    {
        import std.conv : to;
        import std.regex : matchFirst, regex;

        auto m = url.matchFirst(regex(`^https://forge\.test/([\w./-]+)/pull/([1-9]\d*)$`));
        return m.empty ? Nullable!Numbered.init : Nullable!Numbered(Numbered(m[1].idup, m[2].to!long));
    }

    override Nullable!Numbered issue(string url) const
    {
        import std.conv : to;
        import std.regex : matchFirst, regex;

        auto m = url.matchFirst(regex(`^https://forge\.test/([\w./-]+)/issues/([1-9]\d*)$`));
        return m.empty ? Nullable!Numbered.init : Nullable!Numbered(Numbered(m[1].idup, m[2].to!long));
    }

    override string pullLink(string repository, long number) const
    {
        import std.conv : to;

        return "https://forge.test/" ~ repository ~ "/pull/" ~ number.to!string;
    }

    override string issueLink(string repository, long number) const
    {
        import std.conv : to;

        return "https://forge.test/" ~ repository ~ "/issues/" ~ number.to!string;
    }

    override string repositoryName(string reference) const
    {
        import std.algorithm : startsWith;

        return reference.startsWith("https://forge.test/") ? reference["https://forge.test/".length .. $] : reference;
    }

    override PullHead pullHead(string url)
    {
        if (failing.length) throw new ForgeError(failing);
        if (auto known = url in pulls) return *known;
        throw new ForgeError("no such pull request");
    }
}
