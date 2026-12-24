/**
 * Agent backends. A backend is one vendor's way of running an agent: its sign-ins, its model catalogue and, in the
 * host, its sessions. The rest of the server holds no vendor names; it asks the backend that an account's
 * `provider` selects. To add a vendor, subclass `AgentBackend` and list it in `agentBackends`.
 */
module headcount.agent;

import std.datetime.systime : SysTime;
import std.typecons : Nullable;

public import headcount.agent.account;
public import headcount.agent.externals : External;
import headcount.agent.planuse : WeeklyRead;
public import headcount.agent.profile : nativeProfile, profileDir;
public import headcount.agent.record : MODEL_MOVED, RecordLine, Sending, shownIn, TURN_ENDED, Turnlet;
public import headcount.agent.session;
public import headcount.agent.turn;
import headcount.db : DB;
import headcount.rawjson : Raw;

abstract class AgentBackend
{
    /// The value of `accounts.provider` that selects this backend.
    abstract string id() const;

    /// The backend's name as shown to people.
    abstract string label() const;

    /// Who runs its models, and so whose rules a request can fall foul of.
    abstract string maker() const;

    // ── sign-ins ──

    /// The sign-in kind a new account gets when none is named.
    AccountKind defaultKind() const
    {
        return AccountKind.machine;
    }

    /// Refuse a sign-in kind this backend has no accounts of.
    void checkKind(AccountKind kind) const
    {
    }

    /// What kind of credential a sign-in kind is, in words. An account cannot move between two that differ.
    string credential(AccountKind kind) const
    {
        return "a sign-in";
    }

    /// The command a person runs to sign an account in.
    abstract string signIn(const Account a) const;

    /// Where this backend's client keeps its sign-in and sessions for an account with no directory of its own.
    string defaultProfileDir() const
    {
        import std.path : buildPath;
        import headcount.agent.profile : userHome;

        return buildPath(userHome, "." ~ id);
    }

    /// An example name for the environment variable an API-key account reads its key from.
    string exampleKeyVariable() const
    {
        import std.uni : toUpper;

        return id.toUpper ~ "_API_KEY_TEAM_B";
    }

    // ── running sessions ──

    /// Why an account that signs in this way cannot run agent sessions, or null when it can.
    string noRuntimeReason(AccountKind kind) const
    {
        return null;
    }

    final bool runnable(AccountKind kind) const
    {
        return noRuntimeReason(kind) is null;
    }

    /**
     * What a reply says of the account's quota, when the reply is the runtime's own notice that the quota ran
     * out and nothing the agent said. Null for any other reply.
     */
    Nullable!QuotaRefusal quotaRefusal(string reply, SysTime at) const
    {
        return Nullable!QuotaRefusal.init;
    }

    /// Whether sessions that name no account may fall back to one of this backend's.
    bool hostDefault() const
    {
        return false;
    }

    /// Whether the client of a backend that is no such fallback is installed here: only then is this machine's own sign-in registered for it.
    bool installed() const
    {
        return false;
    }

    /// The environment variable that sets a model for every session of this backend on the host, or null.
    string hostModelVariable() const
    {
        return null;
    }

    // ── what can be said of a session from outside it ──

    /**
     * Whether a session's prompt cache is probably still held. `calls` are its turns that reached the provider,
     * newest first, and never empty. A backend whose vendor publishes its retention overrides this.
     */
    Warmth cacheWarmth(const Turn[] calls, AccountKind kind, SysTime now) const
    {
        return observed(calls, label ~ ": cache retention is unpublished; no warmth is estimated.");
    }

    /// What every estimate reports from the turns themselves, before a backend adds what it knows of retention.
    protected final Warmth observed(const Turn[] calls, string note) const
    {
        Warmth w = {runtime: id, last_call_at: calls[0].anchor, last_hit_ratio: calls[0].hitRatio, note: note};
        foreach (call; calls)
            if (!call.context_tokens.isNull)
            {
                w.context_tokens = call.context_tokens;
                break;
            }
        return w;
    }

    /// The network a turn of a session in a role gets, and how far the host can enforce it.
    NetworkAccess network(const Access may) const
    {
        const on = may.network.get(true);
        return NetworkAccess(may.network, on, Enforcement.none, on ? "Network on" : "Network off (" ~ may.whose ~ "), not enforced");
    }

    /// What an agent is told of what its shell may do, as a section of its guidance; empty when there is nothing to tell.
    string shellNotice(Shell shell) const
    {
        return null;
    }

    // ── quota ──

    /**
     * The family of models one usage window counts, when it counts only some of them: "opus" for a window
     * of Opus use. Null for a window on the whole account.
     */
    Nullable!string windowFamily(string windowKey) const
    {
        return Nullable!string.init;
    }

    /// Whether a usage window is kept per model. A reading of such a window cannot, alone, be tied to a refusal.
    bool perModel(string windowKey) const
    {
        return !windowFamily(windowKey).isNull;
    }

    /**
     * The hold that keeps a model waiting on an account of this backend, or null when it may run. A hold on
     * windows that count other models does not apply. Without a model, any hold may.
     */
    final Nullable!QuotaHold applicable(const QuotaHold[] holds, string model) const
    {
        import std.algorithm : filter;
        import std.array : array;
        import headcount.agent.account : longest;

        bool applies(const QuotaHold hold)
        {
            if (hold.quota.isNull || hold.quota.get.unclassified || !model.length || !hold.quota.get.keys.length) return true;
            foreach (key; hold.quota.get.keys)
                if (counts(key, model)) return true;
            return false;
        }

        return longest(holds.filter!(h => applies(h)).array);
    }

    /// Whether a usage window counts a model: a window on the whole account counts every model, one on a family only that family's.
    final bool counts(string windowKey, string model) const
    {
        import std.algorithm : any, splitter;
        import std.string : toLower;

        const family = windowFamily(windowKey);
        return family.isNull || model.toLower.splitter!(c => !(c >= 'a' && c <= 'z') && !(c >= '0' && c <= '9')).any!(part => part == family.get);
    }

    /// Whether a used-up window keeps a model from running. Without a model, a family's window may apply, so it does.
    bool guards(const UsageReading u, string windowKey, string model) const
    {
        return !model.length || counts(windowKey, model);
    }

    /// Whether a window of this key is reported without a length.
    bool undated(string windowKey) const
    {
        return false;
    }

    /// Whether an untouched window is reported at 0% with no reset time, so that it has no cycle to pace yet.
    bool untouchedHasNoReset() const
    {
        return false;
    }

    /**
     * The weekly limits a reading puts on a model. Without a rule that ties each weekly window to the models
     * it counts, a reading that has any cannot be applied.
     */
    WeeklyLimits weeklyLimits(const UsageReading u, string model) const
    {
        import std.algorithm : any;

        return u.windows.any!(w => w.weekly) ? WeeklyLimits(null, "weekly model applicability is ambiguous") : WeeklyLimits.init;
    }

    /// The model a role gets when it names an account of this backend and no model: null leaves it to the provider.
    Nullable!string modelWhenUnnamed(const Account a, Nullable!UsageReading usage) const
    {
        return Nullable!string.init;
    }

    // ── what its client keeps on disk ──

    /// The files and folders this backend's client wrote for one of its sessions, each named exactly and present now.
    // ── sessions its client holds that Headcount did not start ──

    /// Whether this backend can list the sessions its client holds.
    bool listsExternals() const
    {
        return false;
    }

    /// Whether its client keeps memories of its own for each project (`projectnotes`).
    bool keepsProjectNotes() const
    {
        return false;
    }

    /**
     * The sessions this backend's client holds for an account, newest first; with `only`, that one if it is
     * there. `env` is what the client is run with. Throws when they cannot be listed. Where the client must be
     * asked it is waited for, so this is for a thread of its own.
     */
    External[] externals(const Account a, string[string] env, string cwd, string only = null) const
    {
        throw new Exception(label ~ " sessions cannot be listed.");
    }

    /**
     * A session's own entries made into a session of another name, to be carried on apart from the one they
     * came from. Nothing where the backend cannot: its history is then given to a new session as for any move.
     */
    Written branched(const string[] entries) const
    {
        return Written.init;
    }

    /// What a client tells of one of its sessions.
    static struct Told
    {
        string[] entries; /// its history, as entries of a session's record
        string model; /// what it last ran on, where the client says
    }

    /**
     * Whether a session's history must be asked of its client (`told`), which keeps no transcript that can be read.
     * The first turn of a session taken in then has the client copy the original (`TurnSpec.forks`): only what the
     * company holds on to is ever made in the client.
     */
    bool tellsSessions() const
    {
        return false;
    }

    /// Ask the client for the history of the session `id`, which it leaves as it is. Waits for the client: for a thread of its own.
    Told told(const Account a, string[string] env, string id) const
    {
        throw new Exception(label ~ " sessions cannot be read.");
    }

    /// What became of a session that was to be put away in its client's archive.
    enum Archived
    {
        archived,
        missing, /// the profile holds nothing of it
        unconfirmed, /// the client was told, and does not show it as put away
    }

    /// Whether this backend's client keeps an archive that a session the company made can be put away in.
    bool archives() const
    {
        return false;
    }

    /**
     * Put a session away in the archive of the account's client, in the profile the account points to. It only
     * hides the session from the client's list. `ready` is asked once the client can be told, just before it is,
     * and stops it by answering no; the outcome then means nothing. Waits for the client: for a thread of its own.
     */
    Archived archive(const Account a, string[string] env, string cwd, string session, scope bool delegate() ready) const
    {
        throw new Exception(label ~ " sessions cannot be archived.");
    }

    /// An earlier session of this backend, as far as a later one's history reaches into it.
    static struct Earlier
    {
        string nid;
        string at; /// when it began, where that is known
        string[] entries;
        string[] files; /// what they were read from
    }

    /**
     * The earlier sessions whose history the session `nid`, written in `file`, begins with and does not itself
     * hold: oldest first. None for a backend whose sessions hold their own history. Throws, with words fit to
     * show, when a history the session names cannot be read.
     */
    Earlier[] earlier(string file, string profile, string nid) const
    {
        return null;
    }

    /// One part of what a client wrote of a session: the session itself, or under a name of its own something that ran beside it.
    static struct Part
    {
        string sub;
        string[] entries;
        size_t first; /// how many entries the client wrote before these, where not all of them are given
    }

    /// How far a file a client writes was read: `capturedSince` goes on from there.
    static struct Mark
    {
        ulong bytes;
        size_t entries;
    }

    /**
     * Give the entries added to a file since `read` last saw it, a stretch at a time. `read` is brought up to date with
     * each stretch taken. An entry still being written is left for the next time. A file that is not the one read
     * before is read from its start.
     */
    protected static void addedTo(string file, ref Mark[string] read, scope void delegate(const Part) take, string sub = null)
    {
        import std.stdio : File;
        import std.string : strip;
        import headcount.agent.sandbox : openKept;
        import headcount.realfile : NotBeneath;
        import headcount.linebuffer : eachStretch;
        import headcount.rawjson : jsonLines;

        File open;
        // Where the agent keeps its client's files itself, a link may stand in for one: what it leads to is not the client's.
        try open = openKept(file);
        catch (NotBeneath) return;
        const size = open.size;
        auto from = read.get(file, Mark.init);
        if (size == from.bytes) return;
        if (size < from.bytes) from = Mark.init;
        if (from.bytes)
        {
            // What was read ended with a line: where none ends now, the file was written anew.
            char[1] end;
            open.seek(from.bytes - 1);
            if (open.rawRead(end[]).length != 1 || end[0] != '\n') from = Mark.init;
        }
        eachStretch(open, from.bytes, size, (string lines) {
            auto part = Part(sub, null, from.entries);
            auto bytes = from.bytes;
            bool cut;
            foreach (line; lines.jsonLines)
            {
                const entry = line.strip;
                cut = entry.length && !whole(entry);
                if (cut) break;
                if (entry.length) part.entries ~= entry;
                bytes += line.length + 1;
            }
            if (part.entries.length) take(part);
            from = Mark(bytes, from.entries + part.entries.length);
            read[file] = from;
            return !cut;
        });
    }

    // Whether a line that was ended is an entry. Only one still being written can be cut short, and that one has no end yet.
    private static bool whole(string entry) => entry.length > 1 && entry[0] == '{' && entry[$ - 1] == '}';

    /**
     * What this backend's client wrote of a session in `file`, whole entries only. A transcript that only
     * grows is read up to the first entry still being written.
     */
    Part[] captured(string file) const
    {
        import std.file : exists, readText;
        import std.string : indexOf, strip;
        import vibe.data.json : parseJsonString;

        if (!file.length || !file.exists) return null;
        string[] entries;
        for (auto text = readText(file); text.length;)
        {
            const end = text.indexOf('\n');
            const entry = (end < 0 ? text : text[0 .. end]).strip;
            text = end < 0 ? null : text[end + 1 .. $];
            if (!entry.length) continue;
            if (!whole(entry)) break;
            // The last line has not been ended: it may be all there, or not yet.
            if (end < 0)
                try parseJsonString(entry);
                catch (Exception) break;
            entries ~= entry;
        }
        return [Part(null, entries)];
    }

    /**
     * Give what a client has written of a session since it was last asked, where that can be told without reading
     * the whole of it again: `read` holds how far each file was read, and is brought up to date. A long transcript
     * comes in several parts, each there only while `take` runs.
     */
    void capturedSince(string file, ref Mark[string] read, scope void delegate(const Part) take) const
    {
        import std.file : exists;

        if (file.length && file.exists) addedTo(file, read, take);
    }

    /**
     * What tells one entry of this backend's transcript from every other, where its client may hand the same
     * entry over twice. Null where a transcript only grows: the record counts its entries instead.
     */
    string entryKey(string entry) const
    {
        return null;
    }

    /// What this backend's client calls an entry of its transcript on the stream it speaks on while a turn runs. Null for an entry it does not name there.
    string streamId(const Raw entry) const
    {
        return null;
    }

    /// Whether an account of this kind is on a plan whose use is estimated.
    bool planned(AccountKind kind) const
    {
        return false;
    }

    static struct Transcripts
    {
        string[] files, dirs;
        string unresolved; /// why they could not be named, when they could not
    }

    /**
     * A turn in this vendor's client, ready to run. The host runs it on a thread of its own and answers its
     * sink from another.
     */
    LiveTurn turn(TurnSpec spec, TurnSink sink) const
    {
        throw new Exception(label ~ " turns cannot be run by this server yet");
    }

    /**
     * Where the client kept one session's transcript: `session` is the backend's own ID for it, `home` the
     * directory it ran in, `profile` the directory of the account it ran under. Never a pattern: what cannot
     * be named exactly is said to be unresolved, not guessed at.
     */
    Transcripts transcripts(string session, string home, string profile) const
    {
        return Transcripts(null, null, "unknown runtime " ~ id ~ "; native transcript left alone");
    }

    /**
     * Copy what the client needs to resume a session from one profile to another, where that lacks it or has it only in
     * part. Answers whether anything was copied. For a backend whose session is not put back from its record. Throws as
     * `earlier` does, and `NotBeneath` when a link stands in the way; asked again, it goes on from there.
     */
    bool carry(string session, string from, string to) const
    {
        return false;
    }

    // ── models ──

    /// Whether a bare model name is one of this vendor's, going by its name alone.
    abstract bool claims(string model) const;

    /// Whether a model could belong to an account of this backend. `catalogue` is the account's reported model IDs, when known.
    bool fits(string model, const string[] catalogue = null) const
    {
        return !model.length || claims(model);
    }

    /// Whether an account's own reported catalogue, not a model's name, decides what it offers.
    bool catalogueKeyed() const
    {
        return false;
    }

    /// Whether this account offers a model, given its last reading.
    bool offers(const Account a, string model, Nullable!UsageReading usage) const
    {
        return fits(model);
    }

    /// Whether a model may be an account's default, given its last reading.
    bool acceptsDefaultModel(const Account a, string model, Nullable!UsageReading usage) const
    {
        return fits(model);
    }

    /// Why an account that cannot run sessions has no default model.
    string noDefaultModel() const
    {
        return label ~ " accounts that cannot run agents have no default model.";
    }

    /// A reading's model catalogue as pickers should show it.
    Model[] catalogue(Model[] models) const
    {
        return models;
    }

    // ── one sign-in registered as several records, one per quota ──

    /// Whether a sign-in of this kind is registered as a primary record with companions.
    bool splitsQuota(AccountKind kind) const
    {
        return false;
    }

    /// Whether this record of a split sign-in is the one a model runs through.
    bool routes(const Account a, string model, Nullable!UsageReading usage) const
    {
        return true;
    }

    /**
     * Reads one of this backend's sessions in a record, a line at a time and in order, without its subagents'
     * transcripts. A reader keeps what it needs to go on, and nothing of the lines themselves: a record is as
     * long as everything its session ever did.
     */
    interface Reader
    {
        /**
         * Read the next line. What can be seen of it is added to `seen`. True when nothing shown before this line is
         * to be shown any more: `seen` then holds all there is.
         */
        bool read(const RecordLine line, ref Turnlet[] seen);
    }

    /**
     * A reader for one session. With `seeded` false, history that was copied into the session from an earlier one
     * is left out. `whole` asks for the saved record's view: everything that happened, where a backend otherwise
     * shows only what its model still holds. Null when this backend's lines show nothing.
     */
    Reader reader(bool seeded, bool whole) const
    {
        return null;
    }

    /// What can be seen of one of this backend's sessions in a record, all at once.
    final Turnlet[] visible(const RecordLine[] lines, bool seeded = true, bool whole = false) const
    {
        auto by = reader(seeded, whole);
        Turnlet[] all;
        if (by !is null)
            foreach (l; lines)
            {
                if (shownIn(l).length)
                {
                    all ~= Turnlet.marker(l.e);
                    continue;
                }
                Turnlet[] seen;
                if (by.read(l, seen)) all = seen;
                else all ~= seen;
            }
        return all;
    }

    /**
     * Where a text this backend took in will stand in the session's record, as JSON that is kept and later read by
     * `landing`; null when that cannot be told. `mark` is what the client said it knows the text by. `told`: the
     * client itself said it took the text in; otherwise the turn only ended without handing it back.
     */
    string placed(const Sending sent, string mark, bool told) const
    {
        return null;
    }

    /**
     * The origin (`Turnlet.origin`) of the entry that carries a text placed so, among all of a record's lines; null
     * when no such entry is there yet. `taken` holds the origins that earlier deliveries were matched to.
     */
    string landing(const RecordLine[] lines, const Raw place, const bool[string] taken) const
    {
        Landable[] among;
        long[string] counted;
        foreach (l; lines)
        {
            Landable one;
            if (landable(l, counted, one)) among ~= one;
        }
        return landingOf(among, place, taken);
    }

    /// An entry a delivered text may be found as, where the place does not name its entry: what `landingOf` tells them apart by.
    static struct Landable
    {
        string src, origin, nid, sha;
        long at; /// the entry's number in its backend session, or the line's in the record
    }

    /**
     * Whether a line is such an entry, and what it is found by. Called once for each line of a record, in order,
     * with `counted` kept between calls for the backend's own counting.
     */
    bool landable(const RecordLine l, ref long[string] counted, out Landable found) const
    {
        return false;
    }

    /// `landing`, among the entries `landable` gave for the record's lines: a record is read for them once, not for each text.
    string landingOf(const Landable[] among, const Raw place, const bool[string] taken) const
    {
        return null;
    }

    /**
     * The origin a line would be found by, where a text's place names its entry outright. A backend that gives
     * these has its landings looked up in an index of them, not by reading every line for each: `landingAmong`.
     */
    string lineOrigin(const RecordLine l) const
    {
        return null;
    }

    /// Whether this backend's places name their entries, so that `lineOrigin` and `landingAmong` are what finds them.
    bool namesEntries() const
    {
        return false;
    }

    /// The origin of the entry a place names, among the origins `lineOrigin` gave; null when it is not there, or when this backend gives none.
    string landingAmong(const bool[string] origins, const Raw place) const
    {
        return null;
    }

    /// Whether a session moved onto this backend is given its earlier history in its first prompt, there being no session of the backend's own to translate it into.
    bool historyInPrompt() const
    {
        return false;
    }

    /**
     * Make an environment ready for this backend's client to run as an account. An account that is a key takes
     * it from the variable it names, which must be set where the host runs. Throws when the account cannot run.
     */
    void environment(const Account a, ref string[string] env) const
    {
        if (a.kind != AccountKind.apiKey || !keyVariable.length) return;
        const key = env.get(a.value, "");
        if (!key.length) throw new Exception(`account "` ~ a.name ~ `" expects the environment variable ` ~ a.value ~ ", which is not set where the host runs");
        env[keyVariable] = key;
    }

    /**
     * Ask this backend's client about an account: who it is, how much of its limits is used, and the models
     * it offers. `env` is what the client is run with. It waits for the client, so it is for a thread of its own.
     */
    UsageReading reading(const Account a, string[string] env, string cwd) const
    {
        import headcount.agent.readings : noReading;

        return noReading("No probe for provider " ~ id);
    }

    /**
     * Ask this backend's client only how much is left of the weekly limits of an account that is on a plan (`planned`),
     * to tell from the change what turns used. It waits for the client.
     */
    WeeklyRead weekly(const Account a, string[string] env, string cwd) const
    {
        return WeeklyRead(null, "No probe for provider " ~ id);
    }

    /// The environment variable this backend's client reads an API key from; null when it takes none that way.
    string keyVariable() const
    {
        return null;
    }

    /// Whether a session of this backend can be read only by the account that ran it, so that another account must be given its history anew.
    bool sessionTiedToAccount() const
    {
        return false;
    }

    /// A history written out as a session of this backend's own, to be resumed from.
    static struct Written
    {
        string session; /// the new session's ID; empty when the backend cannot be handed a history this way
        string[] entries; /// its transcript, a line each
    }

    /// Write a history out as a new session of this backend, run in `cwd` on `model`. Nothing when it cannot be done.
    Written written(const Turnlet[] history, string cwd, string model) const
    {
        return Written.init;
    }

    /**
     * A session's own entries as the items a new session of this backend is first given. Without `reasoning`,
     * what only the account that produced it can read back is left out. Nothing where the backend is given
     * its history some other way.
     */
    string[] carried(const RecordLine[] lines, bool reasoning = true) const
    {
        return null;
    }

    /// A history from any backend as such items.
    string[] retold(const Turnlet[] history) const
    {
        return null;
    }

    /// The file this backend's client reads to resume a session; null when it resumes some other way.
    string resumeFile(string session, string home, string profile) const
    {
        return null;
    }

    /// What tells one sign-in from another among records that split one. Records with the same key share a session's conversation.
    string sharedSignIn(const Account a) const
    {
        return null;
    }

    /// The part of a sign-in's reading that is this record's own, where one sign-in is split between records.
    UsageReading ownPart(const Account a, UsageReading whole) const
    {
        return whole;
    }

    /// Refuse to register an account whose companions cannot be registered beside it.
    void checkRegistration(DB db, string name, AccountKind kind) const
    {
    }

    /// Called in the transaction that registers a new account, to add its companions.
    void registered(DB db, const Account a) const
    {
    }

    /// Called when an existing account's sign-in is about to change, so its companions follow.
    void repointed(DB db, const Account existing, AccountKind kind, string value) const
    {
    }

    /// Add the companions that sign-ins registered before companions existed are missing. Returns those that could not take their usual name.
    CompanionRename[] backfillCompanions(DB db) const
    {
        return null;
    }

    /// Why a companion cannot be configured itself. `primary` is the record it follows.
    string configureOnPrimary(string primary) const
    {
        return "Configure the sign-in on " ~ primary ~ ".";
    }

    /// Why a companion cannot be removed by itself.
    string removeWithPrimary(string primary) const
    {
        return "Remove " ~ primary ~ " to remove both accounts.";
    }

    // ── what is stored and shown ──

    /// An account as the rest of the server should see it: a backend may withhold a stored reading it knows to be wrong.
    Account sanitized(Account a) const
    {
        return a;
    }

    /// Validate a subscription plan setting for an account that signs in this way. An empty plan clears it.
    PlanSetting checkPlan(AccountKind kind, string plan, Nullable!double usdMonth) const
    {
        import headcount.company.types : fail;

        fail("Only Antigravity sign-ins have a Google plan.");
    }

    /// The plan an account names, or null.
    Nullable!Plan plan(const Account a) const
    {
        return Nullable!Plan.init;
    }

    /// Add what only this backend knows about an account to its view. `parent` is the name of the record it is a companion of, or null.
    void describe(const Account a, ref AccountView view, string parent) const
    {
    }

    // ── this machine's own sign-in ──

    /// The note on the account registered for this machine's own sign-in.
    string machineSignInNote() const
    {
        return "This machine's own " ~ label ~ " sign-in";
    }

    /// Names to try, in order, for the account of this machine's own sign-in.
    string[] machineAccountNames() const
    {
        return [id];
    }

    /// The n-th further name to try when those are all taken, or null to register nothing then.
    string spareMachineAccountName(int n) const
    {
        return null;
    }
}

/// A validated plan setting: the plan's ID and, for a custom plan, its monthly price. Both null clears it.
struct PlanSetting
{
    Nullable!string plan;
    Nullable!double usd_month;
}

/// The weekly limits that apply to one model, or why they cannot be told.
struct WeeklyLimits
{
    UsageWindow[] windows;
    string unclear; /// set when some weekly limit could not be tied to the model
}

/// A companion record registered under another name because its usual one was taken.
struct CompanionRename
{
    Account primary;
    string name, usual;
}

/// Every backend the server knows, in the order model names are matched against them.
const(AgentBackend)[] agentBackends()
{
    import headcount.agent.antigravity : Antigravity;
    import headcount.agent.claude : Claude;
    import headcount.agent.codex : Codex;

    static const(AgentBackend)[] all;
    if (all is null) all = [new Claude, new Antigravity, new Codex];
    return all;
}

/// The backend a provider name selects, or null.
const(AgentBackend) agentBackend(string provider)
{
    foreach (b; agentBackends)
        if (b.id == provider) return b;
    return null;
}

/// The backend of an account. Every stored account has one.
const(AgentBackend) backendOf(const Account a)
{
    auto b = agentBackend(a.provider);
    assert(b !is null, "account " ~ a.name ~ " names an unknown provider");
    return b;
}

/// Why an account cannot run sessions, or null when it can.
string noRuntimeReason(const Account a)
{
    return backendOf(a).noRuntimeReason(a.kind);
}

/// Whether some backend keeps this usage window per model.
bool perModelWindow(string windowKey)
{
    import std.algorithm : any;

    return agentBackends.any!(b => b.perModel(windowKey));
}

/// The provider a bare model name implies when no catalogue names it, or null.
string providerByName(string model)
{
    foreach (b; agentBackends)
        if (b.claims(model)) return b.id;
    return null;
}

unittest
{
    import std.algorithm : canFind;
    import std.exception : assertThrown;

    auto claude = agentBackend("claude"), codex = agentBackend("codex"), gemini = agentBackend("gemini");
    assert(agentBackend("mistral") is null);
    with (AccountKind)
    {
        assert(claude.runnable(machine) && codex.runnable(profile) && gemini.runnable(machine));
        assert(gemini.noRuntimeReason(apiKey).canFind("list models and usage only") && !gemini.runnable(profile));
        assertThrown(codex.checkKind(apiKey));
        claude.checkKind(apiKey);
        assert(gemini.defaultKind == apiKey && claude.defaultKind == machine);
    }
    assert(claude.fits("Opus-5") && !claude.fits("gpt-6") && codex.fits("gpt-6-sol") && !codex.fits("models/gemini-4") && codex.fits(""));
    assert(codex.fits("llama-9") && !codex.fits("sonnet-5")); // anything no other vendor claims is taken to be Codex's
    assert(gemini.fits("claude-x", ["claude-x"]) && !gemini.fits("claude-x") && gemini.fits("gemma-3"));
    assert(providerByName("fable-5") == "claude" && providerByName("learnlm-2") == "gemini" && providerByName("o4") == "codex" && providerByName("llama") is null);
    assert(claude.exampleKeyVariable == "ANTHROPIC_API_KEY_TEAM_B" && gemini.exampleKeyVariable == "GEMINI_API_KEY_TEAM_B");

    // An account that is a key is given to the client under the name the client reads; a key that is not there is said.
    import std.exception : collectExceptionMsg;

    Account keyed = {name: "team", provider: "claude", kind: AccountKind.apiKey, value: "TEAM_KEY"};
    string[string] env = ["TEAM_KEY": "sk-1"];
    claude.environment(keyed, env);
    assert(env["ANTHROPIC_API_KEY"] == "sk-1");
    string[string] bare;
    assert(collectExceptionMsg(claude.environment(keyed, bare)) == `account "team" expects the environment variable TEAM_KEY, which is not set where the host runs`);
    assert(claude.hostModelVariable == "HARNESS_MODEL" && gemini.hostModelVariable is null && claude.hostDefault && !gemini.hostDefault);
    assert(claude.machineSignInNote == "This machine's own Claude sign-in" && codex.machineSignInNote == "This machine's own Codex sign-in");
}
