/**
 * Whose certificates a forge is believed by: those this system trusts.
 *
 * The HTTP library checks no certificate unless it is told to, and OpenSSL is not told of the system's roots by
 * itself. A forge is sent tokens, so without both anyone on the way could take them.
 */
module headcount.forge.trust;

import vibe.stream.tls : TLSContext, TLSPeerValidationMode;

/// Have a client's connections checked: the certificate must lead to a root the system trusts, and name the host asked for.
void checkPeers(TLSContext context) @trusted nothrow
{
    // Set first: without roots nothing is trusted, which is the safe way to fail.
    try context.peerValidationMode = TLSPeerValidationMode.trustedCert;
    catch (Exception) assert(0, "a TLS context would not check its peers");
    try
    {
        import vibe.stream.openssl : OpenSSLContext;

        auto known = cast(OpenSSLContext) context;
        if (known is null) return;
        if (auto roots = systemRoots()) SSL_CTX_set1_cert_store(cast(void*) __traits(getMember, known, "m_ctx"), roots);
    }
    catch (Exception) {}
}

private:

import core.stdc.config : c_long;

extern (C) nothrow @nogc
{
    void* X509_STORE_new();
    void X509_STORE_free(void* store);
    int X509_STORE_add_cert(void* store, void* certificate);
    int X509_STORE_load_locations(void* store, const(char)* file, const(char)* folder);
    void X509_free(void* certificate);
    void SSL_CTX_set1_cert_store(void* context, void* store);
    void ERR_clear_error();
    void* d2i_X509(void** into, const(ubyte)** bytes, c_long length);
}

version (Windows)
{
    import core.sys.windows.wincrypt : CertCloseStore, CertOpenSystemStoreW, HCERTSTORE, PCCERT_CONTEXT, X509_ASN_ENCODING;

    pragma(lib, "crypt32");
    extern (Windows) PCCERT_CONTEXT CertEnumCertificatesInStore(HCERTSTORE store, PCCERT_CONTEXT last) nothrow @nogc;
}

// The certificates this system trusts, read once and shared by every connection.
__gshared void* roots;

void* systemRoots()
{
    synchronized
    {
        if (roots is null) roots = readRoots();
        return roots;
    }
}

version (Windows) void* readRoots()
{
    auto system = CertOpenSystemStoreW(0, "ROOT"w.ptr);
    if (system is null) return null;
    scope (exit) CertCloseStore(system, 0);
    auto found = X509_STORE_new();
    if (found is null) return null;
    size_t count;
    for (PCCERT_CONTEXT each; (each = CertEnumCertificatesInStore(system, each)) !is null;)
    {
        if (!(each.dwCertEncodingType & X509_ASN_ENCODING)) continue;
        const(ubyte)* bytes = each.pbCertEncoded;
        auto certificate = d2i_X509(null, &bytes, cast(c_long) each.cbCertEncoded);
        if (certificate is null) continue; // one OpenSSL cannot read vouches for nobody
        count += X509_STORE_add_cert(found, certificate) == 1;
        X509_free(certificate);
    }
    ERR_clear_error();
    if (count) return found;
    X509_STORE_free(found);
    return null;
}
else void* readRoots()
{
    import std.file : exists;
    import std.process : environment;
    import std.string : toStringz;

    // Where the distributions keep theirs; SSL_CERT_FILE names another, as it does for other programs.
    auto found = X509_STORE_new();
    if (found is null) return null;
    foreach (file; [environment.get("SSL_CERT_FILE", ""), "/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/ca-bundle.pem", "/etc/ssl/cert.pem"])
        if (file.length && file.exists && X509_STORE_load_locations(found, file.toStringz, null) == 1) return found;
    ERR_clear_error();
    X509_STORE_free(found);
    return null;
}

unittest
{
    import vibe.stream.tls : createTLSContext, TLSContextKind;

    auto context = createTLSContext(TLSContextKind.client);
    context.peerValidationMode = TLSPeerValidationMode.none;
    checkPeers(context);
    assert(context.peerValidationMode == TLSPeerValidationMode.trustedCert);
    version (Windows) assert(systemRoots() !is null);
    assert(systemRoots() is systemRoots());
}

// Certificates for tests, made anew each time.
version (unittest)
{
    extern (C) nothrow @nogc
    {
        void* EVP_PKEY_Q_keygen(void* library, const(char)* properties, const(char)* type, ...);
        void EVP_PKEY_free(void* key);
        void* EVP_sha256();
        void* X509_new();
        int X509_set_version(void* certificate, c_long version_);
        void* X509_get_serialNumber(void* certificate);
        int ASN1_INTEGER_set(void* number, c_long value);
        void* X509_getm_notBefore(const void* certificate);
        void* X509_getm_notAfter(const void* certificate);
        void* X509_gmtime_adj(void* time, c_long seconds);
        int X509_set_pubkey(void* certificate, void* key);
        void* X509_get_subject_name(const void* certificate);
        int X509_NAME_add_entry_by_txt(void* name, const(char)* field, int type, const(char)* text, int length, int place, int set);
        int X509_set_issuer_name(void* certificate, const void* name);
        void* X509V3_EXT_conf_nid(void* config, void* context, int kind, const(char)* value);
        int X509_add_ext(void* certificate, void* extension, int place);
        void X509_EXTENSION_free(void* extension);
        int X509_sign(void* certificate, void* key, const void* digest);
        void* BIO_new_file(const(char)* name, const(char)* mode);
        int BIO_free(void* bio);
        int PEM_write_bio_X509(void* bio, const void* certificate);
        int PEM_write_bio_PrivateKey(void* bio, const void* key, const void* cipher, const(ubyte)* pass, int length, void* ask, void* data);
    }

    /// Somebody who vouches for hosts, or a host somebody vouches for.
    package struct TestCertificate
    {
        private void* certificate, key;

        /// One that vouches for itself, and so may for others.
        static TestCertificate authority(string name) => make(name, "CA:TRUE", 87, TestCertificate.init);

        /// One for a host, from this authority.
        TestCertificate vouch(string host) => make(host, "DNS:" ~ host, 85, this);

        private static TestCertificate make(string name, string claim, int kind, TestCertificate by)
        {
            import std.string : toStringz;

            static void* must(void* made)
            {
                assert(made !is null);
                return made;
            }

            TestCertificate c;
            c.key = must(EVP_PKEY_Q_keygen(null, null, "EC", "P-256".ptr));
            c.certificate = must(X509_new());
            if (by.certificate is null) by = c;
            __gshared int serial;
            X509_set_version(c.certificate, 2);
            ASN1_INTEGER_set(X509_get_serialNumber(c.certificate), ++serial);
            X509_gmtime_adj(X509_getm_notBefore(c.certificate), -3600);
            X509_gmtime_adj(X509_getm_notAfter(c.certificate), 3600);
            assert(X509_set_pubkey(c.certificate, c.key) == 1);
            enum LATIN = 0x1001;
            assert(X509_NAME_add_entry_by_txt(X509_get_subject_name(c.certificate), "CN", LATIN, name.toStringz, -1, -1, 0) == 1);
            assert(X509_set_issuer_name(c.certificate, X509_get_subject_name(by.certificate)) == 1);
            auto extension = must(X509V3_EXT_conf_nid(null, null, kind, claim.toStringz));
            assert(X509_add_ext(c.certificate, extension, -1) == 1);
            X509_EXTENSION_free(extension);
            assert(X509_sign(c.certificate, by.key, EVP_sha256()) > 0);
            return c;
        }

        /// Write the certificate and its key for a server to use.
        void write(string certificateFile, string keyFile)
        {
            import std.string : toStringz;

            auto to = BIO_new_file(certificateFile.toStringz, "wb");
            assert(to !is null && PEM_write_bio_X509(to, certificate) == 1);
            BIO_free(to);
            to = BIO_new_file(keyFile.toStringz, "wb");
            assert(to !is null && PEM_write_bio_PrivateKey(to, key, null, null, 0, null, null) == 1);
            BIO_free(to);
        }

        void free()
        {
            X509_free(certificate);
            EVP_PKEY_free(key);
        }
    }

    /// Until what comes back is called, only this authority is trusted, and not those of the system.
    package void delegate() trustOnly(TestCertificate authority)
    {
        auto before = roots, only = X509_STORE_new();
        assert(X509_STORE_add_cert(only, authority.certificate) == 1);
        roots = only;
        return {
            roots = before;
            X509_STORE_free(only);
        };
    }
}
