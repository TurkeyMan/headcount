/**
 * Signatures by which one server shows another that it holds a key, without ever giving the key away.
 *
 * Ed25519, through the OpenSSL library that the connections use. Keys and signatures are passed about as text:
 * base64 as it is written in URLs, without padding.
 */
module headcount.signature;

/// A key and its public half.
struct Keys
{
    string secret, open;
}

/// What a signature looks like, so that anything else can be turned away unread.
enum SIGNATURE_LENGTH = 86;

/// New keys, made of random bytes.
Keys newKeys()
{
    import vibe.crypto.cryptorand : secureRNG;

    ubyte[32] bytes;
    secureRNG.read(bytes[]);
    return keysOf(bytes);
}

/// Sign a text.
string signed(string secret, const(char)[] text)
{
    auto key = EVP_PKEY_new_raw_private_key(ED25519, null, bytesOf!32(secret).ptr, 32);
    auto context = EVP_MD_CTX_new();
    scope (exit)
    {
        EVP_MD_CTX_free(context);
        EVP_PKEY_free(key);
    }
    ubyte[64] signature;
    size_t length = signature.length;
    if (key is null || context is null || EVP_DigestSignInit(context, null, null, null, key) != 1
        || EVP_DigestSign(context, signature.ptr, &length, cast(const(ubyte)*) text.ptr, text.length) != 1 || length != signature.length)
    {
        ERR_clear_error();
        throw new Exception("Signing failed");
    }
    return textOf(signature[]);
}

/// Whether a text was signed by whoever holds the secret half of a public key. Never throws: what cannot be read is not genuine.
bool genuine(string open, const(char)[] text, string signature)
{
    if (!isKey(open) || signature.length != SIGNATURE_LENGTH) return false;
    try
    {
        const bytes = bytesOf!64(signature);
        auto key = EVP_PKEY_new_raw_public_key(ED25519, null, bytesOf!32(open).ptr, 32);
        auto context = EVP_MD_CTX_new();
        scope (exit)
        {
            EVP_MD_CTX_free(context);
            EVP_PKEY_free(key);
        }
        if (key !is null && context !is null && EVP_DigestVerifyInit(context, null, null, null, key) == 1
            && EVP_DigestVerify(context, bytes.ptr, bytes.length, cast(const(ubyte)*) text.ptr, text.length) == 1) return true;
    }
    catch (Exception) {}
    // What is left in the library's queue would be taken for a failure of some connection.
    ERR_clear_error();
    return false;
}

/// Whether a text has the form of a key, or of anything else made of 32 bytes.
bool isKey(string text)
{
    import std.regex : ctRegex, matchFirst;

    return !text.matchFirst(ctRegex!`^[A-Za-z0-9_-]{43}$`).empty;
}

private:

enum ED25519 = 1087; // NID_ED25519

extern (C) nothrow @nogc
{
    void* EVP_PKEY_new_raw_private_key(int type, void* engine, const(ubyte)* key, size_t length);
    void* EVP_PKEY_new_raw_public_key(int type, void* engine, const(ubyte)* key, size_t length);
    int EVP_PKEY_get_raw_public_key(const(void)* key, ubyte* open, size_t* length);
    void EVP_PKEY_free(void* key);
    void* EVP_MD_CTX_new();
    void EVP_MD_CTX_free(void* context);
    int EVP_DigestSignInit(void* context, void** keyContext, const(void)* digest, void* engine, void* key);
    int EVP_DigestSign(void* context, ubyte* signature, size_t* signatureLength, const(ubyte)* text, size_t length);
    int EVP_DigestVerifyInit(void* context, void** keyContext, const(void)* digest, void* engine, void* key);
    int EVP_DigestVerify(void* context, const(ubyte)* signature, size_t signatureLength, const(ubyte)* text, size_t length);
    void ERR_clear_error();
}

string textOf(const(ubyte)[] bytes)
{
    import std.base64 : Base64URLNoPadding;

    return Base64URLNoPadding.encode(bytes).idup;
}

ubyte[] bytesOf(size_t length)(string text)
{
    import headcount.wire : fromBase64Url;

    auto bytes = fromBase64Url(text);
    if (bytes.length != length) throw new Exception("Not a key");
    return bytes;
}

Keys keysOf(const ubyte[32] bytes)
{
    auto key = EVP_PKEY_new_raw_private_key(ED25519, null, bytes.ptr, bytes.length);
    scope (exit) EVP_PKEY_free(key);
    ubyte[32] open;
    size_t length = open.length;
    if (key is null || EVP_PKEY_get_raw_public_key(key, open.ptr, &length) != 1 || length != open.length)
    {
        ERR_clear_error();
        throw new Exception("A key could not be made");
    }
    return Keys(textOf(bytes[]), textOf(open[]));
}

// The published examples of the algorithm (RFC 8032, 7.1), and what is not genuine.
unittest
{
    import std.conv : hexString;

    ubyte[32] one = (cast(const(ubyte)[]) hexString!"9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")[0 .. 32];
    ubyte[32] two = (cast(const(ubyte)[]) hexString!"4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb")[0 .. 32];
    auto first = keysOf(one), second = keysOf(two);
    assert(bytesOf!32(first.open) == cast(const(ubyte)[]) hexString!"d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a");
    assert(bytesOf!32(second.open) == cast(const(ubyte)[]) hexString!"3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c");
    const empty = signed(first.secret, ""), letter = signed(second.secret, "r");
    assert(bytesOf!64(empty) == cast(const(ubyte)[]) hexString!(
        "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"));
    assert(bytesOf!64(letter) == cast(const(ubyte)[]) hexString!(
        "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00"));
    assert(genuine(first.open, "", empty) && genuine(second.open, "r", letter));
    // Another text, another key, another signature, or nothing that could be one.
    assert(!genuine(second.open, "s", letter) && !genuine(first.open, "r", letter) && !genuine(second.open, "r", empty));
    assert(!genuine("", "r", letter) && !genuine(second.open, "r", "") && !genuine(second.open, "r", letter[0 .. $ - 1]) && !genuine("!" ~ second.open[1 .. $], "r", letter));

    const made = newKeys(), other = newKeys();
    assert(isKey(made.secret) && isKey(made.open) && made.secret != other.secret && made.open != other.open && signed(made.secret, "x").length == SIGNATURE_LENGTH);
    assert(genuine(made.open, "x", signed(made.secret, "x")) && !genuine(other.open, "x", signed(made.secret, "x")));
}
