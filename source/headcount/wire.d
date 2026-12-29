/**
 * How the backend's values go onto the wire as JSON. One rule for every reply: a struct becomes an object
 * of its fields, a field named with a trailing underscore (because the plain name is a D keyword) loses it,
 * an empty `Nullable` is `null`, or left out when the field is marked `@embedNullable`, and an enum is its
 * text value.
 */
module headcount.wire;

import std.traits : FieldNameTuple, getUDAs, hasUDA, isArray, isAssociativeArray, isSomeString, OriginalType;
import std.typecons : Nullable;

import vibe.data.json : Json;
import vibe.data.serialization : DefaultPolicy, EmbedNullableIgnoreNullAttribute, IgnoreAttribute, NameAttribute;

private alias Named = NameAttribute!DefaultPolicy;
private alias Ignored = IgnoreAttribute!DefaultPolicy;
private alias Embedded = EmbedNullableIgnoreNullAttribute!DefaultPolicy;

/// Marks a part a caller has to give, though it may be given as null; any other without a value is left out.
enum nullable;

/// The name a field goes by on the wire.
template wireName(T, string field)
{
    alias named = getUDAs!(__traits(getMember, T, field), Named);
    static if (named.length) enum wireName = named[0].name;
    else static if (field.length > 1 && field[$ - 1] == '_') enum wireName = field[0 .. $ - 1];
    else enum wireName = field;
}

Json toWire(T)(auto ref const T value)
{
    static if (is(T == Json)) return cast() value;
    else static if (is(T : Nullable!U, U)) return value.isNull ? Json(null) : toWire(value.get);
    else static if (is(T == enum)) return Json(cast(OriginalType!T) value);
    else static if (is(T == bool)) return Json(value);
    else static if (is(T : long)) return Json(cast(long) value);
    else static if (is(T : double)) return Json(cast(double) value);
    else static if (isSomeString!T) return Json(value.length ? value.idup : "");
    else static if (is(T == typeof(null))) return Json(null);
    else static if (isAssociativeArray!T)
    {
        auto object = Json.emptyObject;
        foreach (key, ref item; value) object[key] = toWire(item);
        return object;
    }
    else static if (isArray!T)
    {
        auto list = Json.emptyArray;
        foreach (ref item; value) list ~= toWire(item);
        return list;
    }
    else static if (is(T == struct) && is(typeof((cast() value).toJson()) == Json)) return (cast() value).toJson();
    else static if (is(T == struct))
    {
        auto object = Json.emptyObject;
        static foreach (field; FieldNameTuple!T)
        {{
            static if (!hasUDA!(__traits(getMember, T, field), Ignored))
            {
                alias F = typeof(__traits(getMember, T, field));
                static if (is(F : Nullable!V, V) && hasUDA!(__traits(getMember, T, field), Embedded))
                {
                    if (!__traits(getMember, value, field).isNull) object[wireName!(T, field)] = toWire(__traits(getMember, value, field).get);
                }
                else object[wireName!(T, field)] = toWire(__traits(getMember, value, field));
            }
        }}
        return object;
    }
    else static assert(0, "No wire form for " ~ T.stringof);
}

/**
 * The bytes of unpadded base64url text that came from outside, such as a cursor a client hands back.
 *
 * No such text is one character over a multiple of four, and for one that is the library's decoder reads a
 * character past its end and writes a byte past the buffer it made: with a text of one character that buffer
 * is empty. Such a text is refused here, as the library refuses any other that is not base64.
 */
ubyte[] fromBase64Url(const(char)[] text)
{
    import std.base64 : Base64Exception, Base64URLNoPadding;

    if (text.length % 4 == 1) throw new Base64Exception("Invalid length of encoded data");
    return Base64URLNoPadding.decode(text);
}

unittest
{
    import std.base64 : Base64Exception, Base64URLNoPadding;
    import std.exception : assertThrown;

    // Whatever was encoded comes back, at every length an encoder makes.
    foreach (n; 0 .. 10)
    {
        ubyte[] bytes;
        foreach (i; 0 .. n) bytes ~= cast(ubyte)(i * 37 + 200);
        assert(fromBase64Url(Base64URLNoPadding.encode(bytes)) == bytes);
    }
    // A length no encoder makes is refused before anything is decoded, and so is what is not base64 at all.
    foreach (bad; ["x", "abcde", "abcdefghi", "!!", "a b"]) assertThrown!Base64Exception(fromBase64Url(bad));
}

unittest
{
    import vibe.data.serialization : embedNullable, ignore, name;

    enum Colour : string { red = "red", darkBlue = "dark_blue" }
    static struct Inner
    {
        long id;
        Nullable!string note;
    }

    static struct Outer
    {
        string scope_, title;
        Colour colour;
        bool on;
        double ratio;
        Nullable!long parent;
        @embedNullable Nullable!string extra;
        @name("override") Nullable!string onSession;
        @ignore long hidden;
        Inner[] items;
        string[string] labels;
        Json raw;
    }

    Outer value = {scope_: "me", colour: Colour.darkBlue, on: true, ratio: 0.5, items: [Inner(1, Nullable!string("n")), Inner(2)], labels: ["a": "b"], raw: Json(7)};
    const j = toWire(value);
    assert(j["scope"] == "me" && j["title"] == "" && j["colour"] == "dark_blue" && j["on"] == true && j["ratio"] == 0.5);
    assert(j["parent"].type == Json.Type.null_ && j["extra"].type == Json.Type.undefined && j["override"].type == Json.Type.null_
        && j["hidden"].type == Json.Type.undefined && j["scope_"].type == Json.Type.undefined);
    assert(j["items"][0]["note"] == "n" && j["items"][1]["note"].type == Json.Type.null_ && j["labels"]["a"] == "b" && j["raw"] == 7);
    assert(toWire(Nullable!long(3)) == 3 && toWire(["x"])[0] == "x");
}
