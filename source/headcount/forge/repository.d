/**
 * A repository on a forge, opened with a credential: what is read of it and changed in it.
 *
 * `Repository` is what the rest of the server asks for; each forge has its own subclass, which knows that
 * forge's API. Every call waits for the forge, so the work is done on a thread that may wait. A call that
 * the forge does not carry out throws: `ForgeRefused` when the forge said no, with its status and, when it
 * is limiting requests, the time it asks to be left alone until; `ForgeError` for anything else.
 */
module headcount.forge.repository;

import core.time : MonoTime;
import std.typecons : Nullable;

import vibe.data.json : Json;

import headcount.forge : ForgeError, PullHead, PullState;
public import headcount.forge.checks : Check, Checks, CheckState, CheckSuite;

/// A read that cannot be had, said in words meant for whoever asked for it.
class Unavailable : ForgeError
{
    this(string msg, string file = __FILE__, size_t line = __LINE__)
    {
        super(msg, file, line);
    }
}

/// A number that names no issue of the repository: none at all, or a pull request.
class NoSuchIssue : ForgeError
{
    this(string file = __FILE__, size_t line = __LINE__)
    {
        super("That number does not identify a GitHub issue in this repository.", file, line);
    }
}

/// A read was given up because the time allowed for it ran out.
class TookTooLong : ForgeError
{
    this(string file = __FILE__, size_t line = __LINE__)
    {
        super("The forge took too long to answer.", file, line);
    }
}

/// Which workflow runs to list: those of a pull request's head, of a branch, or of a commit; all of them when none is named.
struct RunQuery
{
    long pr; /// zero for none
    string branch, sha, workflow, status;
    long page = 1, perPage = 20;
}

/// Which kept files to list: those of one run, or the newest of all runs; by name when one is given.
struct ArtifactQuery
{
    long run; /// zero for all runs
    string name;
    long page = 1, perPage = 20;
}

/// Which jobs of a workflow run to list: those of its latest attempt, or of the one given.
struct JobQuery
{
    long run, attempt; /// no attempt is zero
    long page = 1, perPage = 20;
}

/// What of a pull request to show.
enum PullView : string
{
    details = "details", /// what it says of itself, and how it stands
    files = "files", /// what it changes, as a diff
    commits = "commits",
}

/// Which pull request to show, and what of it.
struct PullQuery
{
    long number;
    PullView view;
    string file; /// only the changes to this file, given whole
    long page = 1, perPage = 20;
}

/// What part of a job's log to read: of the step that failed, of the one given, or from a line on.
struct LogQuery
{
    long run, attempt, job; /// no attempt is zero: then it is whichever the job belongs to
    long step, line; /// zero for none
    long lines = 200;
}

/// Which releases to list: one by its tag, the files of one by its number, or all of them.
struct ReleaseQuery
{
    string tag;
    long release; /// zero for none
    long page = 1, perPage = 20;
}

/// What can be downloaded from a forge.
enum DownloadKind : string
{
    artifact = "artifact", /// what a workflow run kept
    asset = "asset", /// what a release carries
}

/// A file a forge has agreed to send.
struct Download
{
    string name;
    long size = -1; /// as the forge lists it; -1 when it does not say
    long length = -1; /// as the answer carrying it announces; -1 when it does not
}

/// The forge answered and would not do it.
class ForgeRefused : ForgeError
{
    int status;
    long retryAt; /// milliseconds since 1970 before which nothing more should be asked; zero when it set no limit

    this(string msg, int status, long retryAt = 0, string file = __FILE__, size_t line = __LINE__)
    {
        super(msg, file, line);
        this.status = status;
        this.retryAt = retryAt;
    }

    /// Whether the credential was turned away, as opposed to the request.
    bool denied() const => !retryAt && (status == 401 || status == 403);
}

/// No clear answer came to a change: the forge may have made it. Asking again unseen could make it twice.
class ForgeUnsure : ForgeError
{
    this(string what, string file = __FILE__, size_t line = __LINE__)
    {
        super("GitHub did not confirm the change (" ~ what ~ "). It may have been made: look there before asking again.", file, line);
    }
}

/**
 * What changed among a repository's issues since they were last read: the issues and the comments on them,
 * the oldest change first, and where to read on from next time. Everything in it is an outsider's.
 */
struct IssuesRead
{
    string cursors; /// what the next reading goes on from, kept as it is
    Issue[] issues;
    Comment[] comments; /// each with the issue it is `on`
    bool complete; /// both lists were read to their end
}

/// A pull request as its forge has it now.
struct Pull
{
    long number;
    string node; /// the forge's own name for it, where its API wants one
    string url;
    bool open, merged, draft;
    string head, headRef, headRepository; /// the commit at its tip, the branch, and the repository that branch is in
    string base; /// the branch it would merge into
    string title;
    string defaultBranch; /// of the repository; empty when the forge did not say
    string mergedAt, mergeCommit; /// when it was merged and the commit that made, for one that was; empty when the forge did not say
}

/// The open pull requests of a repository, and the branch they are measured against, as they are at one moment.
struct OpenPulls
{
    string main, tip; /// the default branch, and the commit it is at
    string[long] heads; /// by number; one the forge described in part is left out
}

/// A pull request to open.
struct NewPull
{
    string title, body, head, base;
    bool draft;
}

enum MergeMethod : string
{
    merge = "merge",
    squash = "squash",
    rebase = "rebase",
}

/// A comment to make on a pull request: on the conversation, on lines of a file, or in reply to a comment on lines.
struct NewComment
{
    string body;
    string path; /// the file, for a comment on lines
    long line, startLine; /// zero when not given
    string side = "RIGHT";
    string commit; /// the commit the lines are of
    long inReplyTo; /// the comment answered; zero for none
}

/// A comment as the forge has it: on a pull request's conversation, on lines of one, or on an issue.
struct Comment
{
    long id;
    string kind; /// "issue_comment" on a conversation, "review_comment" on lines, "review" for a review as a whole
    string state; /// of a review, in the forge's word; empty otherwise
    long on; /// the issue it is on; zero for one on a pull request
    string node; /// the forge's own name for it; empty when it gave none
    string url, author, association, body;
    bool truncated; /// the body was longer than is kept
    string createdAt, updatedAt;
    string path; /// the file, for one on lines
    long line, inReplyTo, review; /// zero when not given
    string commit;
}

/// A thread of comments on lines of a pull request.
struct Thread
{
    string node; /// the forge's own name for it
    bool resolved, outdated;
    string path; /// empty when the forge gave none
    long line; /// zero when it gave none
    long[] comments; /// the comments in it, by their IDs
}

/// What was said on a pull request, read from where the last reading stopped.
struct Feedback
{
    bool open, draft, merged; /// whether the pull request is
    string head; /// the commit at its tip
    string cursors; /// where this reading stopped, for the forge to carry on from; its own business what is in it
    Comment[] items; /// everything on the parts that changed since
    bool complete; /// every list was read to its end
    bool threadsRead; /// the threads were looked at, and `threads` is what was found
    Thread[] threads;
    bool threadsComplete; /// and all of them were; otherwise the next reading carries on
    Nullable!MergeProof merge; /// the merge, when this reading found the pull request merged and the forge vouches for all of it
}

/// A pull request's merge as its forge vouches for it: full commits, the branch, and a moment in the past.
struct MergeProof
{
    string head, commit, base, at;
    string by; /// who merged it, as the forge names them; empty when it did not say. Theirs, not ours.
}

/// An issue as its forge has it now.
struct Issue
{
    long id, number;
    string url, title, body;
    bool truncated; /// the body was longer than is kept
    bool open;
    string reason; /// why it is closed or was reopened, in the forge's word; empty when it gave none
    string[] labels; /// every one
    string author, association;
    long comments;
    string createdAt, updatedAt;
}

abstract class Repository
{
    /// The forge's own ID for the repository, which survives a rename.
    abstract string id() const;

    /// Its name now, as owner/name.
    abstract string name() const;

    abstract Pull pull(long number);

    /**
     * The same, unless it is as it was when last read: `validator` is what the forge gave with that reading, and
     * is replaced by what it gives with this one. Null when nothing changed, which a forge does not count
     * against what an account may ask of it.
     */
    abstract Nullable!Pull pullIfChanged(long number, ref string validator);
    abstract Pull createPull(NewPull pull);
    abstract Pull editPull(long number, Nullable!string title, Nullable!string body);

    /// Close a pull request without merging it. Throws when it was merged first.
    abstract Pull closePull(long number);

    /// Make a pull request a draft, or ready for review. Returns whether it is a draft afterwards.
    abstract bool setDraft(const Pull pull, bool draft);

    /**
     * Merge a pull request, only if its head is still `head`: a push that races the merge never lands
     * unchecked. Returns the commit the base branch then points at.
     */
    abstract string merge(long number, string head, MergeMethod method);

    /// Delete a branch. One already gone counts as deleted.
    abstract void deleteBranch(string branch);

    /// Every open pull request with its head, a hundred to a request, and where the default branch is.
    abstract OpenPulls openPulls();

    /// How many commits of `base` the commit `head` lacks.
    abstract long behindBy(string base, string head);

    /// The checks on a commit, the latest attempt of each; with `suites`, the suites they run in as well, for a commit judged by all of its checks.
    abstract Checks checks(string head, bool suites = false);

    /// The head of one of its pull requests and where it stands, read within a time.
    PullHead pullHead(long number, MonoTime until)
    {
        const read = pull(number);
        return PullHead(read.head, read.merged ? PullState.merged : read.open ? PullState.open : PullState.closed);
    }

    /// The runs of its workflows, the newest first: one page of them, as data to show. Not every forge has any.
    Json runs(RunQuery query, MonoTime until)
    {
        throw new Unavailable("This forge lists no workflow runs.");
    }

    /// One of its pull requests: what it says, one page of what it changes, or one page of its commits, as data to show.
    Json shown(PullQuery query, MonoTime until)
    {
        throw new Unavailable("This forge shows no pull requests.");
    }

    /// What its workflow runs kept: one page, as data to show.
    Json artifacts(ArtifactQuery query, MonoTime until)
    {
        throw new Unavailable("This forge lists no workflow artifacts.");
    }

    /// The jobs of one of its workflow runs, with their steps: one page, as data to show.
    Json jobs(JobQuery query, MonoTime until)
    {
        throw new Unavailable("This forge lists no workflow jobs.");
    }

    /// The part of one job's log that was asked for, as data to show, with what looks like a secret masked.
    Json jobLog(LogQuery query, MonoTime until)
    {
        throw new Unavailable("This forge keeps no job logs.");
    }

    /// Its releases with what they carry, or one release, or one page of what a release carries, as data to show.
    Json releases(ReleaseQuery query, MonoTime until)
    {
        throw new Unavailable("This forge lists no releases.");
    }

    /**
     * Fetch one file a workflow run kept, or one a release carries. `begin` is told what it is before any of it
     * comes, and may refuse it by throwing; then its bytes go to `part` as they arrive. Where the forge sends
     * the request on to its storage, that is followed here and never told: such a link is a credential.
     */
    void download(DownloadKind kind, long id, MonoTime until, scope void delegate(const Download) begin, scope void delegate(const(ubyte)[]) part)
    {
        throw new Unavailable("This forge keeps no files to download.");
    }

    abstract Comment comment(long number, NewComment comment);

    /**
     * What was said on a pull request since the reading that gave `cursors`; with none, everything. With
     * `threads`, its review threads are read as well, which a forge may only tell by a separate asking.
     */
    abstract Feedback feedback(long number, string cursors, bool threads);

    /// Resolve a review thread of a pull request, or open it again. Returns whether it is resolved afterwards.
    abstract bool resolveThread(long number, string thread, bool resolved);

    /// An issue by its number. Throws when the number is a pull request's: the two share their numbers.
    abstract Issue issue(long number);

    abstract Comment commentIssue(long number, string body);

    /// Close an issue for a reason, "completed" or "not_planned", or open it again.
    abstract Issue setIssueOpen(long number, bool open, string reason = null);

    /**
     * The issues and issue comments changed since the cursors of the reading before. With no cursors it is a
     * first reading: the open issues changed most lately, and cursors that begin now, or, for comments, at
     * `linkedSince` when that is earlier.
     */
    IssuesRead issues(string cursors, string linkedSince = null)
    {
        throw new Unavailable("This forge lists no issues.");
    }

    /**
     * Put one of the status labels on an issue, making the label in the repository when it has none. `still`
     * is asked before each change, and nothing more is changed once it says no.
     */
    void labelIssue(long number, string label, scope bool delegate() still)
    {
        throw new Unavailable("This forge labels no issues.");
    }

    /// Take a status label off an issue. One already gone is no failure.
    void unlabelIssue(long number, string label)
    {
        throw new Unavailable("This forge labels no issues.");
    }
}
