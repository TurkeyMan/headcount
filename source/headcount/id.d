/**
 * Typed row IDs. An ID is one integer, but a ticket's is a different type from a person's, so passing one
 * where the other is expected does not compile.
 */
module headcount.id;

import vibe.data.json : Json;

/**
 * The row ID of one kind of thing. `kind` is any compile-time value that tells kinds apart; the company
 * uses its `Entity` members. Zero names nothing.
 */
struct Id(alias kind)
{
    long value;

    bool opCast(T : bool)() const => value != 0;

    int opCmp(const Id other) const => value < other.value ? -1 : value > other.value;

    /// The bare number, as it follows a prefix such as "T-".
    string toString() const
    {
        import std.conv : to;

        return value.to!string;
    }

    /// On the wire and in stored JSON an ID is its number.
    Json toJson() const => Json(value);

    static Id fromJson(Json source) => Id(source.get!long);
}

/// Whether a type is some kind's ID.
enum isId(T) = is(T == Id!kind, alias kind);

unittest
{
    import std.conv : to;
    import std.typecons : Nullable;
    import vibe.data.json : deserializeJson, serializeToJson;

    enum Thing { apple, pear }
    alias AppleId = Id!(Thing.apple), PearId = Id!(Thing.pear);
    static assert(isId!AppleId && !isId!long && !is(AppleId == PearId));
    static assert(!__traits(compiles, { AppleId a = PearId(1); }) && !__traits(compiles, { AppleId a = 1; }) && !__traits(compiles, { long n = AppleId(1); }));

    const a = AppleId(7);
    assert(a && !AppleId.init && a == AppleId(7) && a < AppleId(8) && "T-" ~ a.to!string == "T-7");
    string[AppleId] names = [a: "seven"];
    assert(names[AppleId(7)] == "seven");

    static struct Row
    {
        AppleId id;
        Nullable!PearId other;
    }

    auto j = serializeToJson(Row(a, Nullable!PearId(PearId(3))));
    assert(j["id"] == 7 && j["other"] == 3 && deserializeJson!Row(j) == Row(a, Nullable!PearId(PearId(3))));
}
