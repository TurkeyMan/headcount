/**
 * What a turn's ending does to its session.
 *
 * A turn ends in one of a few ways: it finished, someone stopped it, the host stopped under it, its account
 * ran out, the backend had an outage, or it failed. Each has one consequence for the session, and that is
 * decided here in one place, from what happened alone, before anything is written.
 */
module headcount.host.turn;

import std.array : join;
import std.regex : ctRegex, matchFirst;
import std.string : strip;

import headcount.company.handover : LIMIT_RESUME;
import std.typecons : Nullable;

import headcount.agent : SafetyStop, Totals, TurnCache, TurnLimit, TurnSpend;
public import headcount.agent : isLimitError, isTransientError;
import headcount.company.types : ConversationId, SessionStatus;
import headcount.host.dispatch : OUTAGE_BACKOFF;

/**
 * Said with every host stop. A client can word a tool call the stop cancelled as a person's refusal, and the host
 * cannot tell which results those were: the agent is left to judge, and every real refusal stands.
 */
private enum HOST_STOP_NOTE = "When the host stops a turn, Claude Code can report a tool call it cancelled as \"The user doesn't want to take this action right now\" or as interrupted by the user. "
    ~ "Such a result just before the stop may be that cancellation, not a refusal: check whether the call took effect before relying on it or running it again. "
    ~ "A genuine refusal still stands wherever it appears in the turn, as does anything people have told you.";
/// What a session is told when its turn was stopped by a pause and it is resumed.
enum PAUSE_RESUME = "You were paused mid-turn and have now been resumed. Your last turn was stopped part-way, possibly in the middle of a tool call. " ~ HOST_STOP_NOTE
    ~ " Check the state of anything you were changing, then carry on.";
/// What a session is told when the host restarted under its turn.
enum RESTART_RESUME = "The host restarted while you were mid-turn. " ~ HOST_STOP_NOTE ~ " Check where your ticket and conversations stand, then carry on.";
/// What a running session is asked when it is to pause, before anything is stopped under it.
enum PAUSE_ASK = "The host is asking you to pause. Stop where you are: start nothing new, do not tidy up or hand over, and end your turn now. "
    ~ "Nothing is wrong with your work, and you will be told when to carry on from this point.";
/// What a session that paused when asked is told when it may carry on.
enum PAUSED_RESUME = "You paused when the host asked you to, and can carry on now from where you stopped. " ~ HOST_STOP_NOTE ~ " Things may have changed meanwhile: check anything you were waiting for.";
/// What a session is told when the host stopped its turn for any other reason.
enum HOST_STOP_RESUME = "Your last turn was interrupted when the host stopped. " ~ HOST_STOP_NOTE ~ " Check where things stand, then carry on.";
/// What a session is told when someone stopped its turn and something was waiting for it.
enum INTERRUPT_RESUME = "Your last turn was stopped part-way on request, possibly in the middle of a tool call: check the state of anything you were changing. "
    ~ "This was waiting for you meanwhile:";
/// What a session is told when an outage cut its turn.
enum OUTAGE_RESUME = "Your last turn was interrupted by a temporary runtime outage, possibly part-way through a tool call. "
    ~ "Check where your ticket, conversations and any changes stand, then carry on.";
/// The error of a turn the host itself stopped.
enum ABORTED = "aborted by host";

/// What a backend said of a usage limit it ran into.
alias Limit = TurnLimit;

/// How a turn ended, as its backend and the host saw it.
struct Outcome
{
    string error; /// empty when it finished
    string[] unanswered; /// messages put into the turn that it never answered
    bool notRetryable; /// trying again would fail the same way
    bool transient; /// an outage
    bool limited; /// the account reached a usage limit
    Limit limit; /// what is known of that limit
    ConversationId[] unansweredChats; /// the chats of the messages it never answered
    ConversationId[] answeredChats; /// the chats of messages put into the turn that it did answer
    Nullable!Totals totals; /// the backend's running totals, where it reports those
    TurnSpend spend; /// what this turn used, where the backend reports that
    TurnCache cache;
    string model; /// the model that answered, where the backend's client put another in the place of the session's
    bool paused; /// the host stopped it for a pause
    bool restarting; /// the host stopped it to stop itself
    bool interrupted; /// someone asked for it to be stopped
    bool complied; /// asked to pause, it ended the turn itself: nothing was cut short
    Nullable!SafetyStop stop; /// the provider's safeguards ended it
}

/// What a session is when its turn ended, as far as the decision needs.
struct Before
{
    string prompt; /// what was queued for it meanwhile
    string error; /// the error its last turn left, if any
    bool resumable; /// its backend has a session to carry on in
    bool endRequested;
}

/// What a finished turn does to its session.
struct Decision
{
    enum Kind { requeue, interrupted, limited, stopped, hold, retry, fail, finish, idle }

    Kind kind;
    SessionStatus status;
    string prompt; /// what is left queued; empty for none
    string error;
}

/**
 * Decide what a finished turn does to its session. In order: a stop someone asked for leaves it idle, keeping
 * whatever was queued for its next message; a stop by the host queues it again; a limit queues it to wait for
 * its account; a stop by the provider's safeguards leaves it idle until a person lets it go on, after one more
 * try where the client made none; an outage backs off a few times and then fails; any other error is tried once more where the
 * session can be resumed, and fails otherwise; a session asked to end finishes; and the rest go idle, or
 * queued when something is waiting. There is no cap on turns. Messages the turn never answered go ahead of
 * what was queued since, having arrived first.
 *
 * `attempts` is how many tries in a row an outage has cost; `awaitingSeed` says the session was about to be
 * given its history on a new backend.
 */
Decision afterTurn(Outcome o, Before s, long attempts = 0, bool awaitingSeed = false)
{
    alias Kind = Decision.Kind;
    const prompt = (o.unanswered ~ (s.prompt.length ? [s.prompt] : null)).join("\n\n");
    string after(string lead) => prompt.length ? lead ~ "\n\n" ~ prompt : lead;

    if (o.interrupted) return Decision(Kind.interrupted, SessionStatus.idle, prompt.length ? after(INTERRUPT_RESUME) : null);
    if (o.error == ABORTED)
        return Decision(Kind.requeue, SessionStatus.queued, after(o.complied ? PAUSED_RESUME : o.paused ? PAUSE_RESUME : o.restarting ? RESTART_RESUME : HOST_STOP_RESUME), s.error);
    // A limit is the account's state, not the session's: the session waits in the queue for the reset, then carries on.
    if (o.limited) return Decision(Kind.limited, SessionStatus.queued, after(LIMIT_RESUME));
    if (!o.stop.isNull && !s.endRequested && (o.stop.get.tried || o.notRetryable || s.error.length || !(s.resumable || awaitingSeed)))
        return Decision(Kind.stopped, SessionStatus.idle, prompt, o.error);
    if (o.error.length && o.transient && !o.notRetryable && !s.endRequested)
    {
        const again = attempts < OUTAGE_BACKOFF.length;
        return Decision(again ? Kind.hold : Kind.fail, again ? SessionStatus.queued : SessionStatus.failed, after(OUTAGE_RESUME), o.error);
    }
    // The error stays on the session until a turn gets through, so that a second in a row fails it.
    if (o.error.length && !o.notRetryable && (s.resumable || awaitingSeed) && !s.error.length && !s.endRequested)
        return Decision(Kind.retry, SessionStatus.queued, after("Your last turn ended with an error in the runtime (" ~ o.error
            ~ "). Your session was resumed. Check where your ticket and conversations stand, then carry on."), o.error);
    if (o.error.length) return Decision(Kind.fail, SessionStatus.failed, prompt, o.error);
    if (s.endRequested) return Decision(Kind.finish, SessionStatus.done, prompt, s.error);
    return Decision(Kind.idle, prompt.length ? SessionStatus.queued : SessionStatus.idle, prompt);
}

unittest
{
    alias Kind = Decision.Kind;

    assert(isLimitError("You've hit your weekly limit") && isLimitError("HTTP 429") && !isLimitError("boom") && !isLimitError(null));
    assert(isTransientError("503 Service Unavailable") && isTransientError("ECONNRESET") && isTransientError(" Workspace routing discovery failed "));
    assert(!isTransientError("Stream closed (503)") && !isTransientError("rate limit 529") && !isTransientError("bad argument"));

    // A turn that finished: idle, or queued again when something arrived meanwhile; done when it was asked to end.
    assert(afterTurn(Outcome.init, Before.init) == Decision(Kind.idle, SessionStatus.idle));
    assert(afterTurn(Outcome(unanswered: ["First."]), Before(prompt: "Second.")) == Decision(Kind.idle, SessionStatus.queued, "First.\n\nSecond."));
    assert(afterTurn(Outcome.init, Before(endRequested: true)).kind == Kind.finish);

    // Stopped by a person: idle, with what was waiting said to be waiting.
    assert(afterTurn(Outcome(error: ABORTED, interrupted: true), Before.init) == Decision(Kind.interrupted, SessionStatus.idle));
    assert(afterTurn(Outcome(interrupted: true), Before(prompt: "Later.")).prompt == INTERRUPT_RESUME ~ "\n\nLater.");

    // Stopped by the host: queued again, told why.
    assert(afterTurn(Outcome(error: ABORTED, paused: true), Before.init) == Decision(Kind.requeue, SessionStatus.queued, PAUSE_RESUME));
    assert(afterTurn(Outcome(error: ABORTED, restarting: true), Before(prompt: "Later.")).prompt == RESTART_RESUME ~ "\n\nLater.");
    assert(afterTurn(Outcome(error: ABORTED), Before.init).prompt == HOST_STOP_RESUME && afterTurn(Outcome(error: ABORTED), Before(prompt: "Later.")).prompt == HOST_STOP_RESUME ~ "\n\nLater.");
    assert(RESTART_RESUME == "The host restarted while you were mid-turn. When the host stops a turn, Claude Code can report a tool call it cancelled as \"The user doesn't want to take this action right now\" or as interrupted by the user. Such a result just before the stop may be that cancellation, not a refusal: check whether the call took effect before relying on it or running it again. A genuine refusal still stands wherever it appears in the turn, as does anything people have told you. Check where your ticket and conversations stand, then carry on.");

    // Asked to pause, and paused: queued to carry on, without being told that something was cut short.
    assert(afterTurn(Outcome(error: ABORTED, paused: true, complied: true), Before(prompt: "Later.")) == Decision(Kind.requeue, SessionStatus.queued, PAUSED_RESUME ~ "\n\nLater."));

    // A limit waits for the account; an outage backs off, then fails.
    assert(afterTurn(Outcome(error: "usage limit", limited: true), Before.init) == Decision(Kind.limited, SessionStatus.queued, LIMIT_RESUME));
    assert(afterTurn(Outcome(error: "503", transient: true), Before.init, 2) == Decision(Kind.hold, SessionStatus.queued, OUTAGE_RESUME, "503"));
    assert(afterTurn(Outcome(error: "503", transient: true), Before.init, 3) == Decision(Kind.fail, SessionStatus.failed, OUTAGE_RESUME, "503"));

    // The provider's safeguards: tried once more where the client has not, and then left for a person, with what was waiting.
    const flagged = Nullable!SafetyStop(SafetyStop("cyber", "Flagged.")), refused = Nullable!SafetyStop(SafetyStop("cyber", "Flagged.", null, true));
    assert(afterTurn(Outcome(error: "Flagged.", stop: flagged), Before(resumable: true)).kind == Kind.retry);
    assert(afterTurn(Outcome(error: "Flagged.", stop: flagged), Before(resumable: true, error: "Flagged.", prompt: "Later.")) == Decision(Kind.stopped, SessionStatus.idle, "Later.", "Flagged."));
    assert(afterTurn(Outcome(error: "Flagged.", stop: refused), Before(resumable: true)) == Decision(Kind.stopped, SessionStatus.idle, null, "Flagged."));
    assert(afterTurn(Outcome(error: "Flagged.", stop: refused), Before(resumable: true, endRequested: true)).kind == Kind.fail);

    // Any other error is tried once more where there is a session to resume; a second in a row, or none to resume, fails.
    auto retried = afterTurn(Outcome(error: "boom"), Before(resumable: true));
    assert(retried.kind == Kind.retry && retried.status == SessionStatus.queued && retried.error == "boom"
        && retried.prompt == "Your last turn ended with an error in the runtime (boom). Your session was resumed. Check where your ticket and conversations stand, then carry on.");
    assert(afterTurn(Outcome(error: "boom"), Before(resumable: true, error: "boom")) == Decision(Kind.fail, SessionStatus.failed, null, "boom"));
    assert(afterTurn(Outcome(error: "boom"), Before.init).kind == Kind.fail && afterTurn(Outcome(error: "boom"), Before.init, 0, true).kind == Kind.retry);
    assert(afterTurn(Outcome(error: "boom", notRetryable: true), Before(resumable: true)).kind == Kind.fail);
}
