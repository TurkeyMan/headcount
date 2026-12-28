/**
 * Running a turn, as every backend sees it.
 *
 * A backend runs a turn in its vendor's client: it is given what to say and where to work, and it reports
 * how the turn went. While the turn runs it needs things only the host can give: the answers to the
 * agent's tool calls, and leave to write to a path. It asks for them through a sink.
 *
 * Nothing here knows of the company or its database. A turn runs on a thread of its own, and the host
 * answers the sink from its own; the two share nothing else.
 */
module headcount.agent.turn;

import std.typecons : Nullable;

import vibe.data.json : Json;

import headcount.agent.sandbox : Sight;
import headcount.agent.session : Totals, TurnCache, TurnSpend;

/// What a backend is given to run one turn.
struct TurnSpec
{
    string prompt;
    string home; /// the session's own directory
    string cwd; /// where the client runs; the home unless the session was begun elsewhere
    string[] additionalDirs; /// other directories the client may work in
    string guidance; /// the standing guidance, given as system text
    string model, effort; /// empty leaves each to the client
    string resume; /// the backend's own session to carry on in; empty starts one
    bool ownedResume; /// that session is the company's own copy of one taken in, so the client may be told to take it out of its archive
    string profile; /// the directory of the account's sign-in; empty for the machine's own
    string[string] env; /// the environment its processes get
    bool network = true; /// whether its web tools are offered, and its shell the network
    bool confined = true; /// whether its shell is kept to the session's directories, where the backend can keep it there
    bool clientModel; /// with no model named, the client's own configured one is used and the account is not asked for its default
    string[] toolServer; /// the command that serves the session's tools on its standard streams, for a client that starts its own
    string[string] toolEnv; /// what that command alone is given, and no other process of the turn
    /**
     * What a new session of the backend is first given of what went before: items of the backend's own, as JSON.
     * For a backend given its history in its prompt, the first is the text to put before the prompt and the rest
     * are the history's entries, to be written to the new session's part of the record.
     */
    string[] history;
    string forks; /// a session of the client's own to copy and carry on in, for one taken in from outside; without it, or when that fails, `history` is given
    Sight sight; /// what its processes may see of this machine, where the host confines them
    string[] tools; /// the names of the tools the session's tool server serves it, for a client that asks leave for each call
}

/// Whether an error says that an account's usage limit was reached.
bool isLimitError(string error)
{
    import std.regex : ctRegex, matchFirst;

    return error.length && !error.matchFirst(ctRegex!(
        `hit your .{0,40}limit|usage limit|rate[ _-]?limit|limit reached|quota reached|out of (extra )?usage|usageLimitExceeded|too many requests|\b429\b`, "i")).empty;
}

/// Whether an error is an outage that passes: not a limit, and not a tool's stream closing under it.
bool isTransientError(string error)
{
    import std.regex : ctRegex, matchFirst;
    import std.string : strip;

    if (!error.length || isLimitError(error) || !error.matchFirst(ctRegex!(`stream closed`, "i")).empty) return false;
    return !error.matchFirst(ctRegex!(
        `\b5\d\d\b|overloaded|overload_error|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|connection (?:reset|closed)|socket hang up|fetch failed`, "i")).empty
        // Seen from Codex when its connections were being reset.
        || !error.strip.matchFirst(ctRegex!(`^workspace routing discovery failed$`, "i")).empty;
}

/// What a backend said of a usage limit it ran into.
struct TurnLimit
{
    string reason;
    string until; /// when it resets, if the backend said
    bool windowKnown; /// the backend said which quota it was, or that it could not tell
    string window; /// that quota's key; empty with `windowKnown` when it could not tell
    bool initialUnanswered; /// the turn's own prompt never reached the model
}

/// A message put into a turn that it never took, to be given again.
struct Unanswered
{
    string text; /// as it would read as a prompt of its own
    long[] chats; /// the chats it came from
}

/// A change of model that a backend's client made by itself: it asked for one model and was answered by another.
struct ModelChange
{
    string from; /// the model it was to use, if the client said
    string to;
    string reason; /// "safeguards", "credits", "overload", "error", "not_found", "no_access" or "other"
    string detail; /// the client's own words, if it gave any
    bool lasts; /// the client meant it for the rest of the session; otherwise it asks for the first again next turn
    string before; /// the entry of the client's transcript it stands before, by its id on the client's stream (`AgentBackend.streamId`), or the turn's own id when nothing came after it
}

/// A turn that the safeguards of the model's provider stopped, with no other model to take it over.
struct SafetyStop
{
    string kind; /// what they took it for, such as "cyber" or "bio"; "other" when the provider did not say
    string message; /// the provider's words
    string link; /// where it says more; empty for none
    bool tried; /// the client has tried it again itself, so that another try would only repeat it
}

/// Whether an error is a provider's safeguards speaking, for a client that says so in words alone.
bool isSafetyStop(string error)
{
    import std.regex : ctRegex, matchFirst;

    return !error.matchFirst(ctRegex!(`flagged for (possible|potential)|safeguards flagged|violates? our usage policy|access to this content for safety reasons`, "i")).empty;
}

/// The first address in a text; empty for none.
string linkIn(string text)
{
    import std.regex : ctRegex, matchFirst;
    import std.string : stripRight;

    auto m = text.matchFirst(ctRegex!(r"https://[^\s<>()\[\]]+"));
    return m.empty ? null : m.hit.stripRight(".,;:!?'\"");
}

/// How a turn went.
struct TurnResult
{
    string error; /// empty when it finished
    bool completed; /// a result arrived with nothing left unread
    bool notRetryable;
    bool transient; /// the backend said the failure is one that passes
    Nullable!TurnLimit limit;
    Nullable!Totals totals; /// running totals for the session, where the backend reports those
    TurnSpend spend; /// this turn's own figures, where it reports those
    TurnCache cache;
    Unanswered[] unanswered;
    long[] answeredChats; /// the chats of messages put into the turn that it did take
    Nullable!SafetyStop stop; /// the provider's safeguards ended it
}

/**
 * What a running turn asks of the host. Called on the turn's thread, and each call may wait for the host.
 */
interface TurnSink
{
    /// The backend's own session is known, the model it runs, and the file its client writes it to where there is one.
    void started(string session, string model, string transcript);

    /// What the record holds of a session the backend has lost, as items a new one can be given; none when it cannot be rebuilt.
    string[] recall(string session);

    /// A line for the session's log.
    void note(string line);

    /**
     * Entries for the record of a session of the backend whose client keeps no transcript the host can read, each
     * as the record holds it. `seeded` marks history copied in from an earlier session.
     */
    void wrote(string session, const string[] entries, bool seeded);

    /// An MCP message from the agent's client for the tools; null when it has no answer.
    Nullable!Json tools(Json message);

    /// Why a tool may not write to a path; empty when it may.
    string refusal(string path);

    /// Whether all agents are paused, so that nothing more is to be put into the turn.
    bool held();

    /**
     * Whether the prompt is to be kept back a little longer, because what the account has left is still being read:
     * what this turn uses can only be told from readings taken before it uses any.
     */
    bool keepsBack();

    /// The account's usage has moved near or past a limit: a fresh reading is worth taking.
    void usageMoved();

    /// The client has put another model in the place of the one the turn was started with.
    void modelMoved(const ModelChange change);

    /**
     * The backend's client has taken a text in: the turn's prompt, for receipt 0, or the message that was put into
     * the turn with that receipt. `mark` is what the client knows the text by, where it gives it a name of its own.
     */
    void received(long receipt, string mark);
}

/**
 * A turn, as the host holds it. The host makes one, runs it on a thread of its own, and may speak to it from
 * another while it runs.
 */
interface LiveTurn
{
    /// Run the turn to its end. Called once.
    TurnResult run();

    /**
     * Put a message into the turn. `asPrompt` is how it reads as a prompt of its own, should the turn end
     * before taking it. False when the turn is already over. A message accepted is either taken by the
     * turn or handed back in its result. `receipt` is what the sink is told once the client has taken it in.
     * An `urgent` one may cancel what the agent has under way; any other waits for it.
     */
    bool steer(string text, bool urgent, string asPrompt, long[] chats, long receipt);

    /// Stop the turn.
    void abort();
}
