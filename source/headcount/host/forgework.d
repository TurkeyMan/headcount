/**
 * The host's work on forges through their APIs: the writes workers queued, marking signed-off pull requests
 * ready for merging, and watching for the merges that complete tickets and the checks that sign-offs wait for.
 *
 * A forge is waited for, so the work runs on a thread of its own, one cycle at a time. The company's
 * database belongs to the host's thread: this one reaches it only through the mailbox, between calls to the
 * forge. A write is judged again as things stand just before it is made, so that a role, a link or an
 * account taken away after it was queued refuses it before anything changes.
 *
 * Somebody waits for a write, and nobody for a reading. So what was queued meanwhile goes first between the
 * readings of any two pull requests, and the long round over every open one is made a few at a time, a cycle
 * each. Whatever was looked up before such a pause is looked up again, or checked, before it is acted on.
 *
 * A change the forge refuses because it limits the account was not made. It waits until the limit ends and is
 * then begun anew, but for the steps it had taken by then. One refused for any other reason, or of which it is not
 * known whether it was made, is never repeated. Whoever meets a limit holds the account for all the others.
 */
module headcount.host.forgework;

import core.atomic : atomicLoad, atomicStore;
import core.time : Duration, hours, minutes, MonoTime, msecs, seconds;

import std.algorithm : all, any, canFind, filter, map, maxElement, sort;
import std.array : array, join;
import std.conv : to;
import std.typecons : Nullable;

import vibe.data.json : Json;

import headcount.background : background;
import headcount.company : Company;
import headcount.company.forgeaccounts : RequiredCheck;
import headcount.company.forgewatch : Landing, Merged, Target, Waiting;
import headcount.company.forgewrites : Queued, ReadyDue;
import headcount.company.pullactions : Action, ACTION_ATTEMPTS, ForgeUnavailable, Reach, TicketPulls;
import headcount.company.types;
import headcount.forge : ForgeError;
import headcount.forge.checks : Outcome, verdict;
import headcount.forge.repository : Check, CheckState, Comment, ForgeRefused, ForgeUnsure, MergeMethod, NewComment, NewPull, NoSuchIssue, OpenPulls, Pull, Repository;
import headcount.host.mailbox : Mailbox;

/// How many queued writes, and how many signed-off heads, one cycle deals with.
enum WRITES_PER_CYCLE = 8, READY_PER_CYCLE = 4;

/// How often a signed-off head that could not be marked ready is tried before it is given up, and how long it waits between.
enum READY_ATTEMPTS = 3;
/// ditto
enum READY_RETRY = 60.seconds;

/// How often signed-off tickets are looked at when nothing is queued.
enum READY_EVERY = 5.seconds;

/// How long one pull request, or one ticket's checks, is left between readings, and how many are read in a cycle.
enum READ_EVERY = 5.seconds;
/// ditto
enum READS_PER_CYCLE = 16;

/// How often the pull requests of a sign-off are looked at while their checks decide nothing, and how long something must keep them from it before its people are told.
enum LOOK_EVERY = 1.minutes;
/// ditto
enum STALLED_FOR = 10.minutes;

/// How many review actions one cycle carries out, how long one that failed waits for each try it has had, and how often pull requests are measured against their base.
enum ACTIONS_PER_CYCLE = 20;
/// ditto
enum ACTION_RETRY = 60.seconds;
/// ditto
enum BEHIND_EVERY = 10.minutes;

/// How many pull requests one cycle measures against their base. The next cycle carries on.
enum BEHIND_PER_CYCLE = 8;

/// How long the list of a repository's open pull requests serves to measure them.
enum LISTED_FOR = 5.minutes;

/// How long a pull request found closed is taken to be closed, unless it is on the list again.
enum CLOSED_FOR = 1.hours;

/// How long a repository opened for reading is taken to have kept its name.
enum OPEN_FOR = 10.minutes;

// The time now, in milliseconds since 1970.
private long nowMs()
{
    import std.datetime.systime : Clock;

    return Clock.currStdTime / 10_000 - 62_135_596_800_000;
}

private string brief(string commit) => commit.length > 12 ? commit[0 .. 12] : commit;

private Json view(const Pull p)
{
    return Json(["pr": Json(p.url), "number": Json(p.number), "draft": Json(p.draft), "head": Json(p.head), "branch": Json(p.headRef), "base": Json(p.base), "title": Json(p.title)]);
}

final class ForgeWork
{
    private Company company;
    private Mailbox mail;
    private void delegate(string) log;
    private bool busy_;
    private shared bool stopped;
    private MonoTime readyAt;

    private static struct Retry
    {
        int attempts;
        MonoTime at;
        bool marked; // it was marked ready, or may have been
    }

    // Signed-off heads whose marking failed, by ticket, pull request and head. Kept by the working thread alone, as is all that follows.
    private Retry[string] retries;

    private static struct Opened
    {
        Repository repository;
        MonoTime until;
    }

    // Repositories opened for reading, by account, its generation and the repository.
    private Opened[string] readers;

    // What was last read of a watched pull request.
    private static struct Seen
    {
        string validator; /// what the forge gave with that reading, by which it says "unchanged" next time
        Nullable!Merged merge;
        MonoTime due;
    }

    private Seen[string] seen;
    private MonoTime[long] checksDue; // by ticket

    // What keeps a waiting sign-off's checks from ever being read as passed or failed, and since when.
    private static struct Stall
    {
        MonoTime lookDue, since;
        string[] ways;
    }

    private Stall[long] stalls; // by ticket
    private MonoTime behindAt;

    // A pull request to be measured against its base, and the ticket it was first found on. Whom to tell, and when, is asked as it is measured.
    private static struct Measured
    {
        TicketId ticket;
        string pr;
        long account; // the one it waited for when it was last tried
    }

    private Measured[] unmeasured; // what is left to be measured

    private static struct Listed
    {
        OpenPulls found;
        MonoTime until;
        bool[string] grew; // whether the base has only grown since these commits
    }

    private Listed[string] lists; // as `readers`

    // What a pull request was found to be: closed, or so many commits behind with these two commits.
    private static struct Counted
    {
        MonoTime closed; /// until when it is taken to be closed
        string head, tip;
        long by;
        bool atLeast; /// it may be further behind by now
    }

    private Counted[string] counted; // by pull request

    private bool notingCloses; // while the heads of a sign-off are read
    private string[] closed; // the pull requests closed meanwhile

    /// Told once a merge was made, on the host's thread: the repository's mirror is to be fetched at once.
    void delegate(long account, string repository) merged;

    this(Company company, Mailbox mail, void delegate(string) log)
    {
        this.company = company;
        this.mail = mail;
        this.log = log;
    }

    /// Whether a cycle is in progress.
    bool busy() const => busy_;

    /// Start nothing more. The call to a forge in progress ends by itself; nothing is applied after it.
    void stop()
    {
        atomicStore(stopped, true);
    }

    private bool isStopped() => atomicLoad(stopped);

    /// Start a cycle, if none is in progress and there is something to do. Called every pass of the host.
    void pass()
    {
        if (busy_ || isStopped) return;
        const at = MonoTime.currTime;
        if (company.forgeWrites.pending().isNull && !company.pullActions.anyDue(stamp()))
        {
            if (at < readyAt) return;
            readyAt = at + READY_EVERY;
            if (!company.forgeWrites.dueReady().length && !((company.forgeWatch.any() || company.issueWatch.any()) && company.forgeAccounts.anyReady(nowMs()))
                && !company.ticketIssues.stale(nowMs(), 1).length) return;
        }
        busy_ = true;
        background({
            try cycle();
            catch (Throwable t)
            {
                if (!isStopped)
                {
                    try mail.ask({ log("[forge] " ~ t.msg); });
                    catch (Exception) {}
                }
            }
            mail.send({ busy_ = false; });
        });
    }

    // ── on the working thread: the company is reached only through `on` ──

    private T on(T)(scope T delegate() job) => mail.get!T(job);

    private void on(scope void delegate() job)
    {
        mail.ask(job);
    }

    private void cycle()
    {
        if (goOn()) readySignedOff();
        if (!isStopped) watchMerges();
        if (!isStopped) watchChecks();
        if (!isStopped) watchFeedback();
        if (!isStopped) watchIssues();
        if (!isStopped) syncIssues();
        if (!isStopped) measureBehind();
    }

    // Make what is queued, writes before review actions. Asked between the readings of any two pull requests: false once stopped.
    private bool goOn()
    {
        foreach (i; 0 .. ACTIONS_PER_CYCLE)
        {
            makeWrites();
            if (isStopped) return false;
            auto next = on(() => company.pullActions.next(stamp()));
            if (next.isNull) return true;
            act(next.get);
        }
        return !isStopped;
    }

    private void makeWrites()
    {
        foreach (i; 0 .. WRITES_PER_CYCLE)
        {
            if (isStopped) return;
            auto next = on(() => company.forgeWrites.pending());
            if (next.isNull) break;
            const q = next.get;
            Json result;
            ForgeRefused limit;
            string error = on(() => company.forgeWrites.lost(q));
            if (notingCloses && q.kind == "pr_close") closed ~= pullKey(q.repository, q.number);
            try
                if (!error.length) result = run(q);
            catch (Exception e)
            {
                if (isStopped) return;
                error = e.msg;
                limit = limitIn(e);
            }
            on({
                // It stays queued, and is not given again before the limit ends.
                if (limit !is null) holdAccount(q.account, limit);
                else if (error.length) company.forgeWrites.refused(q.id, error);
                else company.forgeWrites.made(q.id, result);
            });
        }
    }

    // The refusal, if that is what something failed of and the forge only limits the account.
    private static ForgeRefused limitIn(Exception e)
    {
        auto refused = cast(ForgeRefused) e;
        return refused !is null && refused.retryAt ? refused : null;
    }

    // On the host's thread: leave an account alone for as long as the forge asked.
    private void holdAccount(long account, const ForgeRefused limit)
    {
        company.forgeAccounts.health(account, company.forgeAccounts.generation(account), limit, nowMs());
    }

    // Something failed that is only reported, not thrown on: if it was a limit, the account is held all the same.
    private void heed(long account, Exception e)
    {
        auto limit = limitIn(e);
        if (limit !is null && !isStopped) on({ holdAccount(account, limit); });
    }

    // Ask something through an account, which a limit then holds: that account, whichever the project uses by now.
    private T through(T)(long account, scope T delegate() job)
    {
        try return job();
        catch (Exception e)
        {
            heed(account, e);
            throw e;
        }
    }

    // On the host's thread, before anything is asked for through an account: refuse as the forge would while it limits the account.
    private void notLimited(long account)
    {
        if (const until = company.forgeAccounts.limitedUntil(account, nowMs())) throw new ForgeRefused("GitHub limits this account for now.", 403, until);
    }

    private static string pullKey(string repository, long number) => repository ~ "#" ~ number.to!string;

    // A repository opened to make one queued write, which must still be allowed as things are now.
    private Repository open(const Queued q)
    {
        auto opening = on(() {
            company.forgeWrites.authorize(q.id);
            return company.forgeAccounts.opening(q.account, q.repository, true);
        });
        return opening();
    }

    private void recheck(const Queued q)
    {
        on({ company.forgeWrites.authorize(q.id); });
    }

    private static string text(const Json j) => j.type == Json.Type.string ? j.get!string : null;
    private static long whole(const Json j) => j.type == Json.Type.int_ ? j.get!long : 0;
    private static bool yes(const Json j) => j.type == Json.Type.bool_ && j.get!bool;

    private Json run(const Queued q)
    {
        auto repo = open(q);
        switch (q.kind)
        {
        case "issue_comment":
        case "issue_close":
            return issue(q, repo);
        case "pr_create":
            return create(q, repo);
        case "pr_update":
            return update(q, repo);
        case "pr_close":
            return close(q, repo);
        case "pr_comment":
            return comment(q, repo);
        case "pr_resolve":
            const thread = text(q.args["thread"]);
            const resolved = repo.resolveThread(q.number, thread, yes(q.args["resolved"]));
            on({ company.forgeFeed.rememberThread(q.repository, q.number, thread, resolved); });
            return Json(["pr": q.args["url"], "thread": Json(thread), "resolved": Json(resolved)]);
        case "pr_merge":
            return merge(q, repo);
        default:
            fail("Unknown forge operation.");
            assert(0);
        }
    }

    private Json issue(const Queued q, Repository repo)
    {
        const number = whole(q.args["number"]);
        bool changed = yes(q.done["moved"]);
        try
        {
            recheck(q);
            const found = repo.issue(number);
            recheck(q);
            bool open = found.open;
            if (q.kind == "issue_close" && !changed)
            {
                const wanted = yes(q.args["reopen"]), reason = text(q.args["reason"]).length ? text(q.args["reason"]) : "completed";
                if (open != wanted || (!wanted && found.reason != reason))
                {
                    open = repo.setIssueOpen(number, wanted, wanted ? null : reason).open;
                    changed = true;
                    on({
                        company.forgeWrites.took(q.id, "moved");
                        company.forgeFeed.issueMoved(q.repository, number, open, open ? "reopened" : reason);
                    });
                }
            }
            auto result = Json(["issue": Json(found.url), "state": Json(open ? "open" : "closed")]);
            if (q.args["body"].type == Json.Type.string)
            {
                recheck(q);
                const made = repo.commentIssue(number, text(q.args["body"]));
                on({ company.forgeFeed.recordOwnIssueComment(q.repository, made); });
                result["comment"] = made.url;
                result["comment_id"] = made.id;
            }
            return result;
        }
        catch (ForgeRefused e)
        {
            // Begun anew, it leaves the state as it is by then if it had changed it, and goes on with the comment.
            if (e.retryAt) throw e;
            fail((changed ? "The issue state changed, but Serve could not confirm the comment. " : "") ~ "GitHub refused the issue request (" ~ e.status.to!string ~ ")."
                ~ ([401, 403, 404].canFind(e.status) ? " Check the issue and the token’s Issues: Read and write permission." : ""));
        }
        catch (ForgeError e) fail((changed ? "The issue state changed, but Serve could not confirm the comment. " : "") ~ e.msg);
        catch (HeadcountError e) fail((changed ? "The issue state changed, but Serve could not confirm the comment. " : "") ~ e.msg);
        catch (Exception e) fail((changed ? "The issue state changed, but Serve could not confirm the comment. " : "") ~ "Serve could not confirm the GitHub issue request.");
        assert(0);
    }

    private Json create(const Queued q, Repository repo)
    {
        const head = text(q.args["head"]), title = text(q.args["title"]), draft = yes(q.args["draft"]);
        // Where checks are required, a pull request is never opened ready: it starts as a draft and is marked ready once they pass.
        const gate = on(() {
            company.forgeWrites.requirePushed(q, head);
            return !draft && company.forgeWrites.gated(q.repository);
        });
        auto pull = repo.createPull(NewPull(title, text(q.args["body"]), head, text(q.args["base"]), draft || gate));
        if (pull.headRef != head || pull.headRepository != q.repository) fail("GitHub created a pull request for a different branch: " ~ pull.url);
        string held;
        if (gate)
        {
            try pull = markReady(q.account, q.repository, repo, pull);
            catch (Exception e)
            {
                heed(q.account, e);
                held = e.msg;
            }
        }
        auto result = view(pull);
        if (!q.ticket.isNull)
        {
            try on({ company.forgeWrites.link(q, repo.name, head, pull.url, title); });
            catch (Exception e)
            {
                if (held.length) result["ready_held"] = held;
                result["link_error"] = e.msg;
                return result;
            }
            result["linked_ticket"] = "T-" ~ q.ticket.get.value.to!string;
        }
        if (held.length) result["ready_held"] = "Created as a draft. " ~ held;
        result["next"] = "Change it with pr_update; it is " ~ (pull.draft ? "a draft" : "ready for review") ~ ".";
        return result;
    }

    private Json update(const Queued q, Repository repo)
    {
        auto pull = repo.pull(q.number);
        if (!pull.open) fail("The pull request is " ~ (pull.merged ? "merged" : "closed") ~ ".");
        const title = q.args["title"], body = q.args["body"], draft = q.args["draft"];
        // Once made, an edit is not made again after a wait: someone else may have edited it since.
        if ((title.type == Json.Type.string || body.type == Json.Type.string) && !yes(q.done["edited"]))
        {
            pull = repo.editPull(q.number, title.type == Json.Type.string ? Nullable!string(title.get!string) : Nullable!string.init,
                body.type == Json.Type.string ? Nullable!string(body.get!string) : Nullable!string.init);
            on({ company.forgeWrites.took(q.id, "edited"); });
        }
        if (draft.type == Json.Type.bool_)
        {
            if (draft.get!bool && !pull.draft) pull.draft = repo.setDraft(pull, true);
            else if (!draft.get!bool && pull.draft) pull = markReady(q.account, q.repository, repo, pull);
        }
        return view(pull);
    }

    private Json close(const Queued q, Repository repo)
    {
        const pull = repo.pull(q.number);
        if (pull.merged) fail("The pull request is already merged.");
        recheck(q);
        const closed = pull.open ? repo.closePull(q.number) : pull;
        auto result = view(closed);
        result["state"] = closed.open ? "open" : "closed";
        result["merged"] = closed.merged;
        result["changed"] = pull.open;
        return result;
    }

    // Mark a draft ready. Where checks are required, only with all of them passed on its head; and if the head moves meanwhile, it is a draft again.
    private Pull markReady(long account, string repository, Repository repo, Pull pull)
    {
        const gate = on(() => company.forgeWrites.gated(repository));
        if (gate) requireGreen(account, repository, repo, pull, "is ready");
        pull.draft = repo.setDraft(pull, false);
        if (gate)
        {
            // A forge cannot mark a pull request ready only at one head: a push made meanwhile is found afterwards.
            // Begun anew this would find it ready and look no further, so a limit does not put off either step.
            Pull after;
            try after = repo.pull(pull.number);
            catch (ForgeError e)
            {
                heed(account, e);
                fail("The PR was marked ready at " ~ brief(pull.head) ~ ", but its head could not be checked afterwards: " ~ e.msg ~ " Check that it has not moved, or return it to draft.");
            }
            if (after.head != pull.head)
            {
                try repo.setDraft(pull, true);
                catch (ForgeError e)
                {
                    heed(account, e);
                    fail("The head moved to " ~ brief(after.head) ~ " while the PR was marked ready, and it could not be returned to draft: " ~ e.msg ~ " Return it to draft.");
                }
                fail("The head moved to " ~ brief(after.head) ~ " while the PR was marked ready, so it is a draft again. Wait for CI on the new head and retry.");
            }
        }
        return pull;
    }

    // The checks passed on exactly this head: every required one or, where a repository names none, every one GitHub lists. Returns which, in words.
    private string requireGreen(long account, string repository, Repository repo, const Pull pull, string purpose)
    {
        const required = on(() => company.forgeAccounts.requiredChecks(account, repository));
        const what = required.length ? "every required check" : "every GitHub check run";
        const found = verdict(required, repo.checks(pull.head, !required.length));
        if (found.outcome == Outcome.pass) return what;
        string[] reasons;
        foreach (reason; found.checks.filter!(c => c.state == CheckState.failure).map!(c => c.name ~ " (failure)").array ~ found.waiting)
            if (!reasons.canFind(reason)) reasons ~= reason;
        fail("The CI gate needs " ~ what ~ " to pass on head " ~ brief(pull.head) ~ " before the PR " ~ purpose ~ ": " ~ reasons.join(", ") ~ ".");
        assert(0);
    }

    /**
     * Merge an open pull request that is no draft, at the head just read and, where checks are required, found
     * passed: the forge merges only that head. Then its branch is deleted if asked, the mirror is fetched and
     * who merged what is said.
     */
    private Json merge(const Queued q, Repository repo)
    {
        const url = text(q.args["url"]), method = text(q.args["method"]), expected = text(q.args["head"]);
        const pull = repo.pull(q.number);
        if (!pull.open) fail("The pull request is " ~ (pull.merged ? "already merged" : "closed") ~ ".");
        if (pull.draft) fail("The pull request is a draft. Only a PR marked ready for review can be merged.");
        if (expected.length && pull.head != expected) fail("The head is " ~ brief(pull.head) ~ ", not the expected " ~ brief(expected) ~ ". Check the new head and merge again.");
        const gate = on(() => company.forgeWrites.gated(q.repository));
        const green = gate ? requireGreen(q.account, q.repository, repo, pull, "is merged") : null;
        const commit = repo.merge(q.number, pull.head, method.to!MergeMethod);
        string branch, note;
        if (yes(q.args["delete_branch"]))
        {
            const bases = [pull.base, pull.defaultBranch] ~ on(() => company.forgeWrites.bases(q.repository));
            if (pull.headRepository != q.repository) note = "The head branch is in another repository.";
            else if (bases.canFind(pull.headRef)) note = "Serve never deletes a base branch.";
            else
            {
                try repo.deleteBranch(pull.headRef);
                catch (Exception e)
                {
                    heed(q.account, e);
                    note = e.msg;
                }
            }
            branch = note.length ? "kept" : "deleted";
        }
        auto payload = Json(["pr": Json(url), "head": Json(pull.head), "commit": Json(commit), "method": Json(method), "base": Json(pull.base), "ci_gate": Json(gate)]);
        if (branch.length) payload["branch"] = branch;
        on({
            // The next fetch brings the mirror forward anyway.
            try
                if (merged !is null) merged(q.account, q.repository);
            catch (Exception) {}
            const summary = "@" ~ company.org.staff(q.by).handle ~ " merged " ~ url ~ " at head " ~ brief(pull.head) ~ " (" ~ method ~ ") through the company forge account"
                ~ (gate ? ", with " ~ green ~ " green on that head" : "") ~ ". The base branch " ~ pull.base ~ " is now " ~ brief(commit) ~ ".";
            company.forgeWrites.merged(q, summary, payload);
        });
        auto result = Json(["pr": Json(url), "merged": Json(true), "head": Json(pull.head), "commit": Json(commit), "method": Json(method), "base": Json(pull.base)]);
        if (branch.length)
        {
            result["branch"] = pull.headRef;
            result["branch_deleted"] = branch == "deleted";
            if (note.length) result["branch_note"] = note;
        }
        result["next"] = "Serve advances its mirror now; worktree_fetch shows origin/" ~ pull.base ~ " at the merge.";
        return result;
    }

    private Json comment(const Queued q, Repository repo)
    {
        NewComment c = {body: text(q.args["body"]), path: text(q.args["path"]), line: whole(q.args["line"]), startLine: whole(q.args["start_line"]), inReplyTo: whole(q.args["in_reply_to"])};
        if (text(q.args["side"]).length) c.side = text(q.args["side"]);
        if (c.path.length)
        {
            const pull = repo.pull(q.number);
            if (!pull.open) fail("The pull request is closed.");
            c.commit = pull.head;
        }
        const made = repo.comment(q.number, c);
        // Kept as seen, so that the company's own post is never announced as feedback.
        on({ company.forgeFeed.recordOwn(q.repository, q.number, made); });
        auto result = Json(["pr": q.args["url"], "kind": Json(made.kind), "comment_id": Json(made.id), "node_id": made.node.length ? Json(made.node) : Json(null), "url": Json(made.url)]);
        if (c.commit.length) result["commit_id"] = c.commit;
        return result;
    }

    /**
     * Signed-off tickets' draft pull requests are marked ready through the company's account, each signed-off
     * head once: only while the pull request's head is still that one and, where checks are required, they have
     * all passed on it. A head that moved is held, with a note on the ticket.
     */
    private void readySignedOff()
    {
        size_t budget = READY_PER_CYCLE;
        foreach (d; on(() => company.forgeWrites.dueReady()))
        {
            if (!budget || !goOn()) return;
            const key = d.ticket.value.to!string ~ " " ~ d.pr ~ " " ~ d.head;
            const retry = key in retries ? retries[key] : Retry.init;
            if (retry.at > MonoTime.currTime) continue;
            // The ticket may have gone back to review meanwhile.
            if (!on(() => company.forgeWrites.dueReady().canFind(d))) continue;
            budget--;
            void record(string state, string detail)
            {
                retries.remove(key);
                on({ company.forgeWrites.readied(d, state, detail); });
            }

            void tell(string type, string summary, Json payload)
            {
                on({ company.forgeWrites.transition(d.ticket, d.actor, type, summary, payload); });
            }

            bool marked = retry.marked;
            try
            {
                auto opening = on(() {
                    notLimited(d.account);
                    company.forgeAccounts.requireWritable(d.account);
                    return company.forgeAccounts.opening(d.account, d.repository, true);
                });
                auto repo = opening();
                const pull = repo.pull(d.number);
                if (!pull.open) record("skipped", "The PR is " ~ (pull.merged ? "merged" : "closed") ~ ".");
                else if (pull.head != d.head)
                {
                    // Marked before the head was seen to have moved.
                    if (marked && !pull.draft) repo.setDraft(pull, true);
                    record("held", "Head " ~ brief(pull.head) ~ " is not the signed-off " ~ brief(d.head) ~ ".");
                    tell("pr.ready_held", d.pr ~ " not marked ready: its head " ~ brief(pull.head) ~ " moved since sign-off at " ~ brief(d.head)
                        ~ ". After a trivial rebase, review_rebase records the new head; otherwise request a review round.",
                        Json(["pr": Json(d.pr), "signed": Json(d.head), "head": Json(pull.head)]));
                }
                else if (!pull.draft) record("done", "Already ready.");
                else
                {
                    if (on(() => company.forgeWrites.gated(d.repository))) requireGreen(d.account, d.repository, repo, pull, "is ready");
                    // A refusal says that it was not marked; no clear answer does not.
                    try repo.setDraft(pull, false);
                    catch (ForgeUnsure e)
                    {
                        marked = true;
                        throw e;
                    }
                    marked = true;
                    const after = repo.pull(pull.number);
                    if (after.head != d.head)
                    {
                        repo.setDraft(pull, true);
                        record("held", "Head moved to " ~ brief(after.head) ~ " while it was marked ready; returned to draft.");
                    }
                    else
                    {
                        record("done", "Marked ready.");
                        tell("pr.ready", "Serve marked " ~ d.pr ~ " ready for merge through the company forge account: signed off at head " ~ brief(d.head) ~ ".",
                            Json(["pr": Json(d.pr), "head": Json(d.head)]));
                    }
                }
            }
            catch (Exception e)
            {
                if (isStopped) return;
                if (auto limit = limitIn(e))
                {
                    on({ holdAccount(d.account, limit); });
                    retries[key] = Retry(retry.attempts, MonoTime.currTime + (limit.retryAt - nowMs()).msecs, marked);
                    continue;
                }
                const attempts = retry.attempts + 1, reason = e.msg.length > 300 ? e.msg[0 .. 300] : e.msg;
                if (attempts < READY_ATTEMPTS) retries[key] = Retry(attempts, MonoTime.currTime + READY_RETRY * attempts, marked);
                else
                {
                    record("failed", reason);
                    tell("pr.action_failed", marked ? "Serve may have marked " ~ d.pr ~ " ready for merge but could not confirm or undo it: " ~ reason ~ " Unless its head is the signed-off "
                        ~ brief(d.head) ~ ", return it to draft." : "Serve could not mark " ~ d.pr ~ " ready for merge: " ~ reason, Json(["pr": Json(d.pr), "head": Json(d.head), "error": Json(reason)]));
                }
            }
        }
    }
    // ── what reviews ask of pull requests ──

    private static string stamp(Duration ahead = Duration.zero)
    {
        import std.datetime.systime : Clock;
        import std.datetime.timezone : UTC;
        import headcount.db : timestamp;

        return timestamp(Clock.currTime(UTC()) + ahead);
    }

    private static struct Reached
    {
        long account, number;
        Repository repository;
    }

    // A ticket's pull request, opened through the account its own project reaches it by now, which may be another the next time.
    private Reached reached(TicketId ticket, string pr, bool write)
    {
        Reach reach;
        auto opening = on(() {
            reach = company.pullActions.reach(ticket, pr, write);
            notLimited(reach.account);
            return company.forgeAccounts.opening(reach.account, reach.repository, write);
        });
        return Reached(reach.account, reach.number, through(reach.account, () => opening()));
    }

    private void draft(const Action a, bool draft)
    {
        auto at = reached(a.ticket, a.pr, true);
        const pull = through(at.account, () => at.repository.pull(at.number));
        if (pull.draft != draft) through(at.account, () => at.repository.setDraft(pull, draft));
    }

    private void finish(const Action a, string state, string detail)
    {
        on({ company.pullActions.finish(a, state, detail); });
    }

    private void tell(const Action a, string type, string summary, Json payload)
    {
        on({ company.pullActions.tell(a, type, summary, payload); });
    }

    // Return to draft a pull request the host may have made ready. A failure is thrown to be tried again, with the action still marked.
    private void revert(const Action a, const Pull view, string why, long round, string reviewed)
    {
        if (!view.draft) draft(a, true);
        finish(a, "skipped", (view.draft ? "Not ready" : "Reverted") ~ ": " ~ why);
        if (!view.draft)
            tell(a, "pr.ready_reverted", "Host returned " ~ a.pr ~ " to draft " ~ why ~ ".", Json(["pr": Json(a.pr), "round": round ? Json(round) : Json(null),
                "reviewed": reviewed.length ? Json(reviewed) : Json(null), "head": Json(view.head)]));
    }

    private void act(Action a)
    {
        import std.string : chomp;
        import std.uni : toLower;

        static string lower(string s) => s.length ? s[0 .. 1].toLower ~ s[1 .. $] : s;
        const ticket = "T-" ~ a.ticket.value.to!string;
        // A ready whose change may have reached the forge is settled against the forge, never dropped.
        const wasUncertain = a.ready && a.uncertain;
        const ok = on(() => company.pullActions.allowed(a));
        if (ok.refusal.length && !wasUncertain) return finish(a, "skipped", ok.refusal);
        try
        {
            auto at = reached(a.ticket, a.pr, false);
            const view = through(at.account, () => at.repository.pull(at.number));
            // The review may have moved on while the forge was read.
            const again = on(() => company.pullActions.still(a));
            if (!view.open) return finish(a, "skipped", "PR is " ~ (view.merged ? "merged" : "closed") ~ ".");
            if (wasUncertain)
            {
                const why = again.refusal.length ? again.refusal.chomp(".")
                    : view.head != again.head ? "its head " ~ brief(view.head) ~ " is not the reviewed " ~ brief(again.head) : "";
                if (why.length) return revert(a, view, "after an interrupted ready: " ~ lower(why), again.refusal.length ? 0 : again.round, again.refusal.length ? null : again.head);
                if (!view.draft)
                {
                    finish(a, "done", "Ready, confirmed after an interrupted check.");
                    return tell(a, "pr.ready", "Host confirmed " ~ a.pr ~ " ready for merge after an interrupted check: round " ~ again.round.to!string ~ " PASS covers head "
                        ~ brief(view.head) ~ ".", Json(["pr": Json(a.pr), "round": Json(again.round), "head": Json(view.head)]));
                }
            }
            if (again.refusal.length) return finish(a, "skipped", again.refusal);
            if (a.ready && view.head != again.head)
            {
                finish(a, "skipped", "Head " ~ brief(view.head) ~ " is not the reviewed " ~ brief(again.head) ~ ".");
                return tell(a, "pr.ready_held", a.pr ~ " not marked ready: its head " ~ brief(view.head) ~ " moved since the round " ~ again.round.to!string ~ " PASS ("
                    ~ brief(again.head) ~ "). After a trivial rebase, review_rebase marks it ready; otherwise request a review round.",
                    Json(["pr": Json(a.pr), "round": Json(again.round), "reviewed": Json(again.head), "head": Json(view.head)]));
            }
            if (view.draft != a.ready) return finish(a, "done", "Already " ~ (a.ready ? "ready" : "a draft") ~ ".");
            if (a.ready) on({ company.pullActions.uncertain(a, true); });
            try draft(a, !a.ready);
            catch (Exception e)
            {
                // Refused, or never asked for, it was not made.
                const unmade = cast(ForgeUnavailable) e !is null || cast(ForgeRefused) e !is null;
                if (unmade && a.ready && !wasUncertain && !isStopped) on({ company.pullActions.uncertain(a, false); });
                throw e;
            }
            if (a.ready)
            {
                // Ready cannot be made to hold only at one head or one state of the review, so both are looked at again: a
                // round that began or a push that landed meanwhile undoes it at once.
                const after = through(at.account, () => at.repository.pull(at.number));
                const still = on(() => company.pullActions.still(a));
                const why = still.refusal.length ? still.refusal.chomp(".")
                    : after.head != again.head ? "its head moved to " ~ brief(after.head) ~ " while it was being marked" : "";
                if (why.length) return revert(a, after, "right after marking it ready: " ~ lower(why), again.round, again.head);
            }
            finish(a, "done", a.ready ? "Marked ready." : "Returned to draft.");
            tell(a, a.ready ? "pr.ready" : "pr.draft", a.ready ? "Host marked " ~ a.pr ~ " ready for merge: round " ~ again.round.to!string ~ " PASS covers head " ~ brief(view.head) ~ "."
                : "Host returned " ~ a.pr ~ " to draft for review round " ~ again.round.to!string ~ ".", Json(["pr": Json(a.pr), "round": Json(again.round), "head": Json(view.head)]));
        }
        catch (Exception e)
        {
            // Stopped, it stays as it is, marked if the change had begun, for the next host.
            if (isStopped) return;
            const reason = e.msg.length > 200 ? e.msg[0 .. 200] : e.msg;
            // A limit costs it no attempt.
            if (auto limit = limitIn(e)) return on({ company.pullActions.retry(a, reason, stamp((limit.retryAt - nowMs()).msecs)); });
            a.attempts++;
            if (a.attempts < ACTION_ATTEMPTS && cast(ForgeUnavailable) e is null) return on({ company.pullActions.retry(a, reason, stamp(ACTION_RETRY * a.attempts)); });
            finish(a, "failed", reason);
            tell(a, "pr.action_failed", a.uncertain
                ? "Host may have marked " ~ a.pr ~ " ready (" ~ ticket ~ ") but could not confirm or undo it: " ~ reason
                    ~ ". Unless its head is the reviewed one it is NOT approved as it stands; check it and return it to draft with pr_update(draft=true)."
                : "Host could not " ~ (a.ready ? "mark" : "return") ~ " " ~ a.pr ~ " " ~ (a.ready ? "ready" : "to draft") ~ " (" ~ ticket ~ "): " ~ reason
                    ~ ". The review verdict stands; change it with pr_update(draft=" ~ (a.ready ? "false" : "true") ~ ") or on GitHub.",
                Json(["pr": Json(a.pr), "action": Json(a.ready ? "ready" : "draft"), "uncertain": Json(a.uncertain), "error": Json(reason)]));
        }
    }

    /**
     * See how far each open ticket's pull requests are behind the branch they build on, and tell of those past their
     * limit. A round over all of them begins every few minutes, once the last one has ended. While an account is not to
     * be read with, its pull requests stay in the round.
     *
     * What an account may ask of its forge is needed for more than this. So a repository's open pull requests are read
     * as one list, and one is looked at by itself only when it or the branch has moved, and its answer could be another.
     */
    private void measureBehind()
    {
        if (MonoTime.currTime >= behindAt)
        {
            behindAt = MonoTime.currTime + BEHIND_EVERY;
            Measured[] round;
            string[] found;
            foreach (t; on(() => company.pullActions.ticketPulls()))
                foreach (pr; t.pulls)
                    if (!found.canFind(pr))
                    {
                        found ~= pr;
                        round ~= Measured(t.ticket, pr);
                    }
            on({ company.pullActions.keepOnly(found); });
            // What the last round left goes first. The others do not wait for it, as its account may be left alone for long.
            auto left = unmeasured.filter!(m => found.canFind(m.pr)).array;
            unmeasured = left ~ round.filter!(m => !left.any!(l => l.pr == m.pr)).array;
            lists = null;
            foreach (pr; counted.keys)
                if (!found.canFind(pr)) counted.remove(pr);
        }
        Measured[] waiting;
        bool[long] leftAlone; // accounts
        size_t done;
        while (unmeasured.length && done < BEHIND_PER_CYCLE)
        {
            const skipped = (unmeasured[0].account in leftAlone) !is null;
            if (!skipped && !goOn()) break;
            auto m = unmeasured[0];
            unmeasured = unmeasured[1 .. $];
            if (!skipped && measure(m)) done++;
            else
            {
                leftAlone[m.account] = true;
                waiting ~= m;
            }
        }
        unmeasured = waiting ~ unmeasured;
    }

    private ref Listed listed(const Target t, Repository repository)
    {
        const key = readerKey(t), at = MonoTime.currTime;
        if (auto kept = key in lists)
            if (kept.until > at) return *kept;
        auto found = watched(t, () => repository.openPulls(), false);
        lists[key] = Listed(found, at + LISTED_FOR);
        return lists[key];
    }

    // Whether a repository's base has only grown since it was at a commit. Whoever lacked so many of its commits then lacks at least as many now.
    private bool onlyGrew(const Target t, Repository repository, ref Listed list, string since)
    {
        if (auto known = since in list.grew) return *known;
        bool grew;
        try grew = watched(t, () => repository.behindBy(since, list.found.tip), false) == 0;
        catch (ForgeRefused e)
            if (e.status != 404) throw e; // else that commit is gone, as after a forced push
        return list.grew[since] = grew;
    }

    // Returns false when its account is to be left alone for now, and nothing was found.
    private bool measure(ref Measured m)
    {
        const pr = m.pr;
        const ticket = m.ticket;
        Target t = {pr: pr};
        try
        {
            Nullable!TicketPulls asks;
            on({
                asks = company.pullActions.watching(ticket, pr);
                if (asks.isNull) return company.pullActions.forget(pr);
                const reach = company.pullActions.reach(asks.get.ticket, pr, false);
                t.account = reach.account;
                t.repository = reach.repository;
                t.number = reach.number;
                t.generation = company.forgeAccounts.generation(reach.account);
            });
            if (asks.isNull) return true;
            m.account = t.account;
            auto repository = reader(t);
            if (repository is null) return false;
            Pull alone() => watched(t, () => repository.pull(t.number), false);
            bool gone()
            {
                on({ company.pullActions.forget(pr); });
                return true;
            }

            bool closedNow()
            {
                Counted closed = {closed: MonoTime.currTime + CLOSED_FOR};
                counted[pr] = closed;
                return gone();
            }

            auto list = &listed(t, repository);
            const main = list.found.main, tip = list.found.tip;
            string head;
            bool looked; // at this one by itself
            if (auto open = t.number in list.found.heads) head = *open;
            auto known = counted.get(pr, Counted.init);
            if (!head.length)
            {
                // The list may lack one that is open, so it is not taken at its word.
                if (known.closed > MonoTime.currTime) return gone();
                const pull = alone();
                if (!pull.open) return closedNow();
                head = pull.head;
                looked = true;
            }
            void count()
            {
                Counted fresh = {head: head, tip: tip, by: watched(t, () => repository.behindBy(tip, head), false)};
                counted[pr] = known = fresh;
            }

            if (known.head == head && known.tip != tip && known.by > asks.get.limit && onlyGrew(t, repository, *list, known.tip))
            {
                known.tip = tip;
                known.atLeast = true;
                counted[pr] = known;
            }
            if (known.head != head || known.tip != tip) count();
            while (true)
            {
                bool look, recount;
                on({
                    // The ticket may have changed hands, its limit too, or it may have let go of this, while the forge was read.
                    const now = company.pullActions.watching(asks.get.ticket, pr);
                    if (now.isNull) return company.pullActions.forget(pr);
                    company.pullActions.reach(now.get.ticket, pr, false);
                    const past = known.by > now.get.limit, tells = past && !now.get.assignee.isNull && !company.pullActions.told(pr);
                    // Nobody is told to rebase what was pushed or closed since the list was read, nor told less than the whole count.
                    look = tells && !looked;
                    recount = known.atLeast && (tells || !past);
                    if (!look && !recount) company.pullActions.behind(now.get.ticket, now.get.assignee, pr, now.get.limit, known.by, main);
                });
                if (!look && !recount) return true;
                if (look)
                {
                    const pull = alone();
                    if (!pull.open) return closedNow();
                    looked = true;
                    if (pull.head != head)
                    {
                        head = pull.head;
                        recount = true;
                    }
                }
                if (recount) count();
            }
        }
        catch (ForgeUnavailable)
        {
            // A pull request in a repository its ticket's project does not link is not this company's to watch.
            on({ company.pullActions.forget(pr); });
        }
        catch (Exception e)
        {
            if (isStopped) return true;
            const refused = cast(ForgeRefused) e;
            if (refused !is null && refused.retryAt) return false;
            const said = e.msg.length > 200 ? e.msg[0 .. 200] : e.msg;
            on({ log("[pr lifecycle] behind check of " ~ pr ~ " failed: " ~ said); });
        }
        return true;
    }

    // ── reading ──

    private static string readerKey(const Target t) => t.account.to!string ~ ":" ~ t.generation.to!string ~ ":" ~ t.repository;

    // One reading through an account, whose answer says how the account stands with its forge. Without `denials`, one that
    // is refused for another reason than a limit is not held against the account, which may be allowed what matters more.
    private T watched(T)(const Target t, scope T delegate() read, bool denials = true)
    {
        try
        {
            auto got = read();
            on({ company.forgeAccounts.health(t.account, t.generation, null, nowMs()); });
            return got;
        }
        catch (ForgeRefused e)
        {
            if (denials || e.retryAt) on({ company.forgeAccounts.health(t.account, t.generation, e, nowMs()); });
            // A repository no longer found under its name is looked up again.
            if (e.status == 404) readers.remove(readerKey(t));
            throw e;
        }
    }

    // The repository of a pull request, opened to read with; null while its account is not to be read with.
    private Repository reader(const Target t)
    {
        if (!on(() => company.forgeAccounts.canRead(t.account, t.generation, nowMs()))) return null;
        const key = readerKey(t), at = MonoTime.currTime;
        if (auto kept = key in readers)
            if (kept.until > at) return kept.repository;
        auto opening = on(() => company.forgeAccounts.opening(t.account, t.repository));
        auto repository = watched(t, () => opening());
        readers[key] = Opened(repository, at + OPEN_FOR);
        return repository;
    }

    // A pull request read as merged into the base its project builds on, in the past.
    private static Nullable!Merged mergeOf(const Target t, const Pull p, Json key)
    {
        import std.datetime.systime : Clock, SysTime;

        if (!p.merged || p.base != t.base || !p.mergeCommit.length || !p.mergedAt.length) return Nullable!Merged.init;
        try
            if (SysTime.fromISOExtString(p.mergedAt) > Clock.currTime) return Nullable!Merged.init;
        catch (Exception) return Nullable!Merged.init;
        return Nullable!Merged(Merged(t.pr, p.head, t.base, p.mergedAt, p.mergeCommit, key));
    }

    /**
     * Read the pull requests of signed-off tickets, each no more often than every few seconds and only so many
     * in a cycle, and complete every ticket whose heads have all been merged.
     */
    private void watchMerges()
    {
        const landings = on(() => company.forgeWatch.landings());
        const companyId = on(() => company.context.id);
        static string keyOf(const Target t) => readerKey(t) ~ "#" ~ t.number.to!string ~ "@" ~ t.base ~ "/" ~ t.revision.to!string;
        Target[string] distinct;
        foreach (l; landings)
            foreach (t; l.targets) distinct[keyOf(t)] = cast() t;
        foreach (key; seen.keys)
            if (key !in distinct) seen.remove(key);
        MonoTime dueOf(string key) => key in seen ? seen[key].due : MonoTime.init;
        const at = MonoTime.currTime;
        auto due = distinct.keys.filter!(k => dueOf(k) <= at).array;
        due.sort!((a, b) => dueOf(a) < dueOf(b));
        if (due.length > READS_PER_CYCLE) due = due[0 .. READS_PER_CYCLE];
        foreach (key; due)
        {
            if (!goOn()) return;
            const t = distinct[key];
            const previous = key in seen ? seen[key] : Seen.init;
            Seen next = {due: MonoTime.currTime + READ_EVERY};
            try
            {
                auto repository = reader(t);
                if (repository is null) continue;
                string validator = previous.validator;
                auto pull = watched(t, () => repository.pullIfChanged(t.number, validator));
                if (pull.isNull)
                {
                    next.validator = previous.validator;
                    next.merge = cast() previous.merge;
                }
                else
                {
                    next.validator = validator;
                    next.merge = mergeOf(t, pull.get, t.key(companyId));
                    // A merge seen for the first time: the repository's mirror is fetched at once.
                    if (!next.merge.isNull && (previous.merge.isNull || previous.merge.get.commit != next.merge.get.commit))
                        on({
                            company.forgeWatch.merged(t, next.merge.get, landings.filter!(l => l.targets.any!(o => keyOf(o) == key)).map!(l => cast() l.ticket).array);
                            try
                                if (merged !is null) merged(t.account, t.repository);
                            catch (Exception) {}
                        });
                }
            }
            catch (Exception) {}
            seen[key] = next;
        }
        foreach (l; landings)
        {
            Merged[] merges;
            foreach (t; l.targets)
                if (auto s = keyOf(t) in seen)
                    if (!s.merge.isNull && s.merge.get.head == t.head) merges ~= s.merge.get;
            if (merges.length != l.targets.length || isStopped) continue;
            try on({ company.forgeWatch.land(l, merges); });
            catch (Exception e)
            {
                if (isStopped) return;
                on({ log("[forge] T-" ~ l.ticket.value.to!string ~ " was merged but could not be completed: " ~ e.msg); });
            }
        }
    }

    /// Read what was said on the pull requests live tickets link, those longest due first, and tell their tickets of what is new.
    private void watchFeedback()
    {
        foreach (d; on(() => company.forgeWatch.feedbackDue(nowMs())))
        {
            if (!goOn()) return;
            const t = d.watched.target;
            try
            {
                auto repository = reader(t);
                if (repository is null) continue;
                const read = watched(t, () => repository.feedback(t.number, d.cursors, d.threads));
                const head = on(() {
                    company.pullStates.read(t, read, nowMs());
                    company.forgeWatch.takeFeedback(d.watched, read, nowMs());
                    return company.pullStates.checksDue(t, nowMs());
                });
                if (head.length) watchHead(t, repository, head);
            }
            catch (Exception)
            {
                if (isStopped) return;
                on({ company.forgeWatch.feedbackMissed(d.watched, nowMs()); });
            }
        }
    }

    // Read the checks on a pull request's head, to show whether one failed.
    private void watchHead(const Target t, Repository repository, string head)
    {
        import headcount.forge.checks : Checks;

        Checks found;
        try found = watched(t, () => repository.checks(head));
        catch (Exception)
        {
            // The account may read pull requests and not checks: the pull request is open all the same.
        }
        if (!isStopped) on({ company.pullStates.checked(t, head, found.checks, nowMs()); });
    }

    /// Read the issues of the repositories due a reading, and tell their subscribers and their tickets of what is new.
    private void watchIssues()
    {
        foreach (d; on(() => company.issueWatch.due(nowMs())))
        {
            if (!goOn()) return;
            const t = d.target.target;
            try
            {
                auto repository = reader(t);
                if (repository is null) continue;
                const read = watched(t, () => repository.issues(d.cursors, d.target.linkedSince));
                on({ company.issueWatch.take(d, read, nowMs()); });
            }
            catch (Exception)
            {
                if (isStopped) return;
                on({ company.issueWatch.missed(d, nowMs()); });
            }
        }
    }

    /**
     * Bring the issues that tickets point at in step with their tickets: each wears the label of its ticket's
     * status and no other status label, and is closed as completed once its ticket is done. Before every
     * change the link is looked at again, and nothing more is changed once it no longer stands as it stood.
     */
    private void syncIssues()
    {
        import std.algorithm : max, startsWith;
        import std.string : toLower;
        import headcount.company.ticketissues : statusLabel, SYNC_RETRY;

        foreach (s; on(() => company.ticketIssues.stale(nowMs())))
        {
            if (!goOn()) return;
            bool eligible() => !isStopped && on(() => company.ticketIssues.eligible(s));
            try
            {
                auto opening = on(() {
                    if (s.binding.isNull) fail("The ticket project no longer links this GitHub repository.");
                    if (!s.binding.get.writable) fail("The ticket project links this GitHub repository read-only, so Serve does not update the issue.");
                    notLimited(s.binding.get.account);
                    company.forgeAccounts.requireWritable(s.binding.get.account);
                    return company.forgeAccounts.opening(s.binding.get.account, s.repository, true);
                });
                auto repo = opening();
                if (!eligible()) continue;
                const issue = repo.issue(s.number);
                const label = statusLabel(s.status);
                foreach (worn; issue.labels)
                {
                    if (!eligible()) break;
                    if (worn.toLower.startsWith("status:") && worn.toLower != label) repo.unlabelIssue(s.number, worn);
                }
                if (label.length && !issue.labels.canFind!(name => name.toLower == label) && eligible()) repo.labelIssue(s.number, label, &eligible);
                if (s.status == TicketStatus.done && (issue.open || issue.reason != "completed") && eligible()) repo.setIssueOpen(s.number, false, "completed");
                on({ company.ticketIssues.synced(s); });
            }
            catch (Exception e)
            {
                if (isStopped) return;
                const refused = cast(ForgeRefused) e;
                const status = refused is null ? 0 : refused.status;
                auto limit = limitIn(e);
                const message = limit !is null ? "GitHub limits this account for now. Serve will bring the issue in step afterwards."
                    : cast(HeadcountError) e !is null || cast(NoSuchIssue) e !is null ? e.msg
                    : status == 401 || status == 403 || status == 404
                    ? "GitHub refused issue sync (" ~ status.to!string ~ "). Check the issue and the token's Issues: Read and write permission."
                    : "GitHub issue sync could not finish. Serve will retry.";
                on({
                    if (limit !is null) holdAccount(s.binding.get.account, limit);
                    company.ticketIssues.failed(s, message, max(nowMs() + SYNC_RETRY, refused is null ? 0 : refused.retryAt));
                });
            }
        }
    }

    /// Read the checks of the sign-offs that wait for them, each ticket no more often than every few seconds.
    private void watchChecks()
    {
        auto waiting = on(() => company.forgeWatch.waiting());
        foreach (ticket; checksDue.keys)
            if (!waiting.any!(w => w.ticket.value == ticket))
            {
                checksDue.remove(ticket);
                stalls.remove(ticket);
            }
        MonoTime dueOf(const Waiting w) => checksDue.get(w.ticket.value, MonoTime.init);
        const at = MonoTime.currTime;
        auto due = waiting.filter!(w => dueOf(w) <= at).array;
        due.sort!((a, b) => dueOf(a) < dueOf(b));
        if (due.length > READS_PER_CYCLE) due = due[0 .. READS_PER_CYCLE];
        const companyId = due.length ? on(() => company.context.id) : null;
        foreach (w; due)
        {
            if (!goOn()) return;
            checksDue[w.ticket.value] = MonoTime.currTime + READ_EVERY;
            // Whatever cannot be read leaves the sign-off waiting.
            try judge(w, companyId);
            catch (Exception) {}
        }
    }

    // Decide a waiting sign-off, once every required check has ended on its heads and the heads are still those.
    private void judge(const Waiting w, string companyId)
    {
        Json[] checks;
        bool failed, passed = true, unsure, stale;
        string[] bare;
        foreach (i, t; w.targets)
        {
            if (i && !goOn()) return;
            auto repository = reader(t);
            if (repository is null) return;
            const rollup = !w.required[i].length;
            const read = watched(t, () => repository.checks(t.head, rollup));
            const found = verdict(w.required[i], read);
            if (!read.checks.length && !read.suites.any!(s => s.runs > 0))
                bare ~= "GitHub reports no checks for " ~ t.pr ~ " at " ~ brief(t.head) ~ ", and the project's CI gate needs them. Start them, or give that repository a workflow for pull requests.";
            // A reading that cannot decide says nothing yet.
            unsure = unsure || found.outcome == Outcome.incomplete;
            foreach (c; found.checks)
            {
                auto check = Json(["key": t.key(companyId), "head": Json(t.head), "name": Json(c.name), "publisher": Json(c.publisher), "attempt": Json(c.attempt),
                    "url": Json(c.url), "state": Json(cast(string) c.state)]);
                if (c.suite) check["suite"] = c.suite;
                checks ~= check;
            }
            failed = failed || found.outcome == Outcome.fail;
            passed = passed && found.outcome == Outcome.pass;
        }
        // Offered again after a failure, it waits until each check that failed has run anew on the same head.
        static long suiteOf(const Json check) => check["suite"].type == Json.Type.int_ ? check["suite"].get!long : 0;
        if (w.retryAfter.type == Json.Type.array)
            foreach (before; w.retryAfter)
                foreach (check; checks)
                {
                    bool same = check["head"] == before["head"] && check["name"] == before["name"] && check["publisher"] == before["publisher"] && suiteOf(check) == suiteOf(before);
                    foreach (part; ["forge", "authority", "connection", "repository", "change"]) same = same && check["key"][part] == before["key"][part];
                    if (same && before["attempt"].type == Json.Type.int_ && check["attempt"].get!long <= before["attempt"].get!long) stale = true;
                }
        const decided = !unsure && !stale && (failed || passed);
        const at = MonoTime.currTime;
        auto stall = &stalls.require(w.ticket.value, Stall.init);
        if (!decided && stall.lookDue > at) return;
        stall.lookDue = at + LOOK_EVERY;
        // Checks on a head count only while every pull request still points at it: a push made while they ran decides nothing.
        string[] ways;
        notingCloses = true;
        scope (exit)
        {
            notingCloses = false;
            closed = null;
        }
        foreach (t; w.targets)
        {
            if (!goOn()) return;
            auto repository = reader(t);
            if (repository is null) return;
            const pull = watched(t, () => repository.pull(t.number));
            if (pull.head != t.head)
                ways ~= t.pr ~ " moved to " ~ brief(pull.head) ~ " from " ~ (w.reviewed ? "the reviewed " : "") ~ brief(t.head) ~ ". "
                    ~ (w.reviewed ? "After a plain rebase use review_rebase; otherwise request a review round." : "Sign the ticket off again.");
            else if (pull.base != t.base) ways ~= t.pr ~ " targets " ~ pull.base ~ ". The ticket is signed off once it targets " ~ t.base ~ ".";
            else if (!pull.open && !pull.merged) ways ~= t.pr ~ " is closed. Reopen it, or offer the ticket again without it.";
        }
        // One closed here after it was looked at is no longer as it was read: they are all read again when next due.
        if (w.targets.any!(t => closed.canFind(pullKey(t.repository, t.number)))) return;
        if (decided && !ways.length)
        {
            stalls.remove(w.ticket.value);
            on({ company.forgeWatch.checked(w, !failed, Json(checks)); });
            return;
        }
        // It may yet clear by itself: a rebase is recorded after its push, and checks start some time after theirs.
        if (!ways.length) ways = bare;
        if (stall.ways != ways) *stall = Stall(stall.lookDue, at, ways);
        else if (ways.length && at - stall.since >= STALLED_FOR) on({ if (company.forgeWatch.waits(w)) company.reviews.sayStalled(w.ticket, ways); });
    }
}

unittest
{
    import std.algorithm : count, endsWith, startsWith;
    import std.file : exists, mkdirRecurse, rmdirRecurse, tempDir;
    import std.path : buildPath;

    import vibe.data.json : parseJsonString;

    import headcount.company : testCompany, testPosition;
    import headcount.company.context : CompanyContext;
    import headcount.company.events : Emit;
    import headcount.company.forgeaccounts : Connection, ForgeAccess, ProjectLink, Linked = Repository, TokenOwner;
    import headcount.company.forgewrites : CloseReason, IssueChange, Merge, OpenPull = NewPull, PullChange, PullComment;
    import headcount.company.org : Hire;
    import headcount.company.projects : DefineProject;
    import headcount.company.tickets : CreateTicket;
    import headcount.db : found, now;
    import headcount.forge.githubapi : GITHUB_API;
    import headcount.forge.http : Answer, Ask, TestWire;
    import headcount.forge.tokens : newTokenRef, TokenStore;

    enum HEAD = "0123456789abcdef0123456789abcdef01234567", MOVED = "1111111111abcdef0123456789abcdef01234567", MERGED = "89abcdef0123456789abcdef0123456789abcdef";
    enum BASE = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"; // and two digits: a commit of the base, which has those of a lower number before it
    enum LIST = "GET /repos/acme/app/pulls?state=open&sort=created&direction=asc&per_page=100&page=1";
    enum PR = "https://github.com/acme/app/pull/4", SECOND = "https://github.com/acme/app/pull/5";

    auto company = testCompany();
    scope (exit) company.close();
    const root = buildPath(tempDir, "headcount-forgework-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) if (exists(root)) rmdirRecurse(root);
    company.db.context = new CompanyContext(root, "main");
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    company.projects.define(DefineProject(by: manu, slug: "store", name: Nullable!string("Store")));
    const role = testPosition(company, "coder", "Coder", PositionId.init, "worker");
    company.db.run("UPDATE positions SET project_id=1 WHERE id=?", role);
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    const kept = newTokenRef();
    company.forgeAccounts.tokens = new TokenStore(buildPath(root, "github-credentials"));
    company.forgeAccounts.tokens.put(company.context.id, kept, "ghp_kept");
    company.forgeAccounts.connectToken(manu, Connection(installation: "user:42", credentialRef: kept, repositories: [Linked("acme/app", "501", "main")]), TokenOwner("42", "octo"));
    company.forgeAccounts.link(manu, ProjectLink("store", 1, "501", Nullable!string("main")));
    company.forgeAccounts.setAccess(manu, 1, company.forgeAccounts.generation(1), ForgeAccess.readWrite);
    const home = buildPath(root, "homes", "S-1");
    mkdirRecurse(home);
    const session = SessionId(company.db.insert("INSERT INTO sessions (staff_id,position_id,status,home_dir,created_at,updated_at) VALUES (?,?,'running',?,?,?)", ada, role, home, now(), now()));
    company.db.run("INSERT INTO managed_worktrees (staff_id,session_id,project_id,account_id,repo_id,home,path,branch,base_ref,base,pushed_branch,pushed_head,created_at) "
        ~ "VALUES (?,?,1,1,'501',?,?,'ada/app','main','abc','ada/app',?,?)", ada, session, home, buildPath(home, "app"), HEAD, now());
    const ticket = company.tickets.create(CreateTicket(by: manu, title: "Vacuum", assignee: "ada", project: "store"));

    // A forge that keeps two pull requests and an issue, and says what it was asked.
    static struct Kept
    {
        string head = HEAD;
        bool open = true, merged, draft = true;
        string title = "Vacuum the store";
        string mergedAt, base = "main";
    }

    Kept[long] pulls;
    string checks = "success";
    long checkRun = 1;
    size_t unchanged;
    string[string] lists;
    bool issueOpen = true;
    string[] asked;
    void delegate(string) asking; // told of each request as it is made
    string[string] failing; // how a request fails: "limited", "denied", "broken" or "lost"
    string tip = MERGED, farTip; // of the base, here and in another repository
    long[string] lacking; // how many commits of the base a head lacks, by either; else 9
    long unlisted; // an open pull request the list leaves out
    long allowed = -1; // how many more comparisons before the account's limit is reached
    string pullJson(long n)
    {
        const p = pulls[n];
        return `{"number":` ~ n.to!string ~ `,"node_id":"PR_` ~ n.to!string ~ `","html_url":"https://github.com/acme/app/pull/` ~ n.to!string ~ `","state":"` ~ (p.open ? "open" : "closed")
            ~ `","merged":` ~ p.merged.to!string ~ `,"draft":` ~ p.draft.to!string ~ `,"title":"` ~ p.title ~ `","head":{"sha":"` ~ p.head ~ `","ref":"ada/app","repo":{"id":501}},`
            ~ `"base":{"ref":"` ~ p.base ~ `","repo":{"id":501,"default_branch":"main"}}`
            ~ (p.mergedAt.length ? `,"merged_at":"` ~ p.mergedAt ~ `","merge_commit_sha":"` ~ MERGED ~ `"` : "") ~ `}`;
    }

    string issueJson() => `{"id":9001,"number":7,"html_url":"https://github.com/acme/app/issues/7","title":"Crash","body":"","state":"` ~ (issueOpen ? "open" : "closed")
        ~ `","state_reason":` ~ (issueOpen ? "null" : `"not_planned"`) ~ `,"user":{"login":"octo"},"created_at":"2026-12-01T00:00:00Z","updated_at":"2026-12-02T00:00:00Z"}`;
    auto wire = new TestWire;
    company.forgeAccounts.wire = wire;
    wire.answer = (Ask a) {
        const key = a.method ~ " " ~ a.url[GITHUB_API.length .. $];
        asked ~= key;
        if (asking !is null) asking(key);
        switch (failing.get(key, null))
        {
        case "limited": return Answer(403, ["retry-after": "30"], `{"message":"You have exceeded a secondary rate limit"}`);
        case "denied": return Answer(403, null, `{"message":"Resource not accessible"}`);
        case "spent": return Answer(403, ["x-ratelimit-remaining": "0", "x-ratelimit-reset": "99999999999"], `{"message":"Resource not accessible"}`);
        case "garbled": return Answer(201, null, "<html>");
        case "broken": return Answer(502, null, "");
        case "lost": throw new ForgeError("no answer from api.github.com");
        default: break;
        }
        foreach (n; 100L .. 120)
        {
            if (key == "PATCH /repos/acme/app/pulls/" ~ n.to!string) pulls[n].open = false;
            if (key.endsWith(" /repos/acme/app/pulls/" ~ n.to!string)) return Answer(200, null, pullJson(n));
            if (key == "POST /repos/acme/app/issues/" ~ n.to!string ~ "/comments")
                return Answer(201, null, `{"id":` ~ (1000 + n).to!string ~ `,"html_url":"https://github.com/acme/app/pull/` ~ n.to!string ~ `#issuecomment-1","user":{"login":"octo"},`
                    ~ `"body":"Ours","created_at":"2026-12-22T00:00:00Z","updated_at":"2026-12-22T00:00:00Z"}`);
        }
        const sent = a.body.length ? parseJsonString(a.body) : Json.emptyObject;
        long number;
        foreach (n; [4L, 5L, 6L, 7L, 8L, 9L, 3L])
            if (key.canFind("/pulls/" ~ n.to!string) || key.canFind("/issues/" ~ n.to!string ~ "/")) number = n;
        switch (key)
        {
        case "GET /repositories/501":
            return Answer(200, null, `{"id":501,"full_name":"acme/app"}`);
        case "POST /repos/acme/app/pulls":
            pulls[4] = Kept(draft: sent["draft"].get!bool);
            return Answer(201, null, pullJson(4));
        case "GET /repos/acme/app/pulls/4", "GET /repos/acme/app/pulls/5", "GET /repos/acme/app/pulls/6", "GET /repos/acme/app/pulls/7", "GET /repos/acme/app/pulls/8",
                "GET /repos/acme/app/pulls/9", "GET /repos/acme/app/pulls/3":
            // As GitHub does: what has not changed since it was last read is not sent again.
            import std.digest.crc : crc32Of;
            import std.digest : toHexString;

            const etag = `"` ~ crc32Of(pullJson(number)).toHexString.idup ~ `"`;
            if (a.headers.get("If-None-Match", null) == etag)
            {
                unchanged++;
                return Answer(304, null, "");
            }
            return Answer(200, ["etag": etag], pullJson(number));
        case "PATCH /repos/acme/app/pulls/4", "PATCH /repos/acme/app/pulls/5":
            if (sent["title"].type == Json.Type.string) pulls[number].title = sent["title"].get!string;
            if (sent["state"].type == Json.Type.string) pulls[number].open = false;
            return Answer(200, null, pullJson(number));
        case "POST /graphql":
            const node = sent["variables"]["id"].get!string, n = node[3 .. $].to!long, ready = sent["query"].get!string.canFind("markPullRequestReadyForReview");
            pulls[n].draft = !ready;
            const field = ready ? "markPullRequestReadyForReview" : "convertPullRequestToDraft";
            return Answer(200, null, `{"data":{"` ~ field ~ `":{"pullRequest":{"id":"` ~ node ~ `","isDraft":` ~ (!ready).to!string ~ `}}}}`);
        case "POST /repos/acme/app/pulls/4/comments":
            return Answer(201, null, `{"id":901,"node_id":"PRRC_1","html_url":"https://github.com/acme/app/pull/4#discussion_r901","user":{"login":"octo"},"author_association":"OWNER",`
                ~ `"body":"Here","path":"a.d","line":3,"commit_id":"` ~ HEAD ~ `","created_at":"2026-12-22T00:00:00Z"}`);
        case "PUT /repos/acme/app/pulls/4/merge":
            pulls[4].open = false;
            pulls[4].merged = true;
            return Answer(200, null, `{"merged":true,"sha":"` ~ MERGED ~ `"}`);
        case "DELETE /repos/acme/app/git/refs/heads/ada/app":
            return Answer(204, null, "");
        case "GET /repos/acme/app/commits/" ~ HEAD ~ "/check-runs?filter=latest&per_page=100":
            if (!checks.length) return Answer(200, null, `{"total_count":0,"check_runs":[]}`);
            return Answer(200, null, `{"total_count":1,"check_runs":[{"id":` ~ checkRun.to!string ~ `,"name":"test","head_sha":"` ~ HEAD ~ `","html_url":"https://github.com/acme/app/runs/1","status":"completed",`
                ~ `"conclusion":"` ~ checks ~ `","app":{"slug":"github-actions"},"check_suite":{"id":70}}]}`);
        case "GET /repos/acme/app/commits/" ~ HEAD ~ "/check-suites?per_page=100":
            return Answer(200, null, `{"total_count":1,"check_suites":[{"id":70,"head_sha":"` ~ HEAD ~ `","status":"completed","conclusion":"` ~ checks
                ~ `","updated_at":"2026-12-22T00:00:00Z","latest_check_runs_count":1,"app":{"slug":"github-actions"}}]}`);
        case "GET /repos/acme/app/issues/7":
            return Answer(200, null, issueJson());
        case "PATCH /repos/acme/app/issues/7":
            issueOpen = sent["state"] == "open";
            return Answer(200, null, issueJson());
        case "POST /repos/acme/app/issues/7/comments":
            return Answer(201, null, `{"id":950,"html_url":"https://github.com/acme/app/issues/7#issuecomment-950","user":{"login":"octo"},"body":"Not ours",`
                ~ `"created_at":"2026-12-22T00:00:00Z","updated_at":"2026-12-22T00:00:00Z"}`);
        default:
            // What was said on a pull request, a page at a time.
            if (key.canFind("?per_page=50&page=")) return Answer(200, null, lists.get(key, "[]"));
            if (key.canFind("/compare/"))
            {
                import std.array : split;

                const near = key.startsWith("GET /repos/acme/app/");
                if (near && allowed == 0) return Answer(403, ["retry-after": "30"], "");
                if (near && allowed > 0) allowed--;
                const two = key.split("/compare/")[1].split("?")[0].split("...");
                const by = two[1].startsWith(BASE) ? (two[0] > two[1]) : lacking.get(two[1], lacking.get(two[0], 9));
                return Answer(200, null, `{"behind_by":` ~ by.to!string ~ `}`);
            }
            if (key == "GET /repos/acme/app/git/ref/heads/main") return Answer(200, null, `{"object":{"sha":"` ~ tip ~ `"}}`);
            if (key == LIST) return Answer(200, null, "[" ~ pulls.keys.filter!(n => pulls[n].open && n != unlisted).map!(n => pullJson(n)).join(",") ~ "]");
            if (key.canFind("/repos/acme/other/") || key == "GET /repositories/502")
            {
                import std.array : replace;

                const far = pullJson(100).replace("acme/app/pull/100", "acme/other/pull/7").replace(`"number":100`, `"number":7`).replace(`"id":501`, `"id":502`);
                if (key == "GET /repositories/502") return Answer(200, null, `{"id":502,"full_name":"acme/other"}`);
                if (key.endsWith("/pulls/7")) return Answer(200, null, far);
                if (key.endsWith("/git/ref/heads/main")) return Answer(200, null, `{"object":{"sha":"` ~ farTip ~ `"}}`);
                if (key == LIST.replace("acme/app", "acme/other")) return Answer(200, null, "[" ~ far ~ "]");
            }
            return Answer(404, null, `{"message":"Not Found"}`);
        }
    };

    auto mail = new Mailbox;
    string[] said;
    auto work = new ForgeWork(company, mail, (line) { said ~= line; });
    string[] fetched;
    work.merged = (long account, string repository) { fetched ~= account.to!string ~ ":" ~ repository; };
    // The host's part: start what is due and attend to the working thread until it is done.
    void settle()
    {
        work.readyAt = MonoTime.init;
        work.pass();
        while (work.busy)
        {
            mail.wait(1.seconds);
            mail.drain();
        }
    }

    Json outcome(Json queued)
    {
        settle();
        return company.forgeWrites.status(queued["operation"].get!long, manu);
    }

    auto writes = company.forgeWrites;

    // With nothing queued, nothing signed off and no pull request linked, the forge is not asked anything.
    settle();
    assert(!asked.length);

    // A pull request is opened as the draft that was asked for, and put on its ticket.
    auto opened = outcome(writes.open(ada, session, OpenPull("app", "Vacuum the store", "Why", true, Nullable!TicketId(ticket))));
    assert(opened["status"] == "ready" && opened["pr"] == PR && opened["number"] == 4 && opened["draft"] == true && opened["linked_ticket"] == "T-1"
        && opened["next"] == "Change it with pr_update; it is a draft.", opened.toString);
    assert(company.codeRefs.of(ticket)[0].pr_url.get == PR && company.db.get("SELECT pr_number FROM forge_write_ops WHERE id=1")["pr_number"] == 4);
    assert(wire.asked[0].headers["Authorization"] == "Bearer ghp_kept");

    // Its title is changed and it is marked ready; with no checks required, none are read.
    auto changed = outcome(writes.change(ada, session, PullChange(PR, Nullable!string("Vacuum it"), Nullable!string.init, Nullable!bool(false))));
    assert(changed["status"] == "ready" && changed["title"] == "Vacuum it" && changed["draft"] == false && !asked.canFind!(k => k.canFind("check-runs")), changed.toString);

    // It is shown beside its people as it was last read: a draft then, and open once read again.
    assert(company.pullStates.of(ticket, nowMs())[0].label == "#4");

    // What others say on a pull request its ticket links reaches the ticket's assignee: not what was there when it was first
    // read, but what comes after, quoted as what an outsider said.
    assert(company.db.get("SELECT baselined_at, state FROM forge_pr_feedback_prs WHERE repo_id='501' AND pr_number=4")["state"] == "open");
    lists["GET /repos/acme/app/issues/4/comments?per_page=50&page=1"] = `[{"id":77,"html_url":"https://github.com/acme/app/pull/4#issuecomment-77","user":{"login":"octo"},`
        ~ `"author_association":"MEMBER","body":"Please   rename\u202e this","created_at":"2026-12-22T01:00:00Z"}]`;
    company.db.run("UPDATE forge_pr_feedback_prs SET due_at=0");
    settle();
    auto heard = company.db.get("SELECT id, summary FROM events WHERE type='ticket.pr_feedback' ORDER BY id DESC LIMIT 1");
    assert(heard["summary"] == "T-1: 1 new GitHub feedback item on " ~ PR ~ " from @octo", heard.toString);
    assert(company.db.get("SELECT notified_event FROM forge_pr_feedback WHERE item_id='77'")["notified_event"] == heard["id"]);
    import headcount.company.forgewatch : feedbackNotice, plainSnippet;
    import headcount.forge.repository : Said = Comment;

    assert(plainSnippet("Please   rename\u202e this") == "Please rename this" && plainSnippet("abcdef", 3) == "abc…");
    Said example = {kind: "review_comment", author: "octo", association: "MEMBER", body: "Use «this»", path: "a.d", line: 3, url: "https://github.com/acme/app/pull/4#discussion_r1"};
    assert(feedbackNotice(ticket, PR, [example]).canFind("\n- Inline comment by @octo [MEMBER] on a.d:3: «Use this» https://github.com/acme/app/pull/4#discussion_r1"));
    // Read again with nothing new, nobody is told twice.
    company.db.run("UPDATE forge_pr_feedback_prs SET due_at=0");
    settle();
    assert(company.db.get("SELECT COUNT(*) n FROM events WHERE type='ticket.pr_feedback'")["n"] == 1);

    // A comment on a line is made at the head as it is, and kept as the company's own.
    auto commented = outcome(writes.comment(ada, session, PullComment(PR, "Here", Nullable!string("a.d"), Nullable!long(3))));
    assert(commented["status"] == "ready" && commented["kind"] == "review_comment" && commented["comment_id"] == 901 && commented["commit_id"] == HEAD, commented.toString);
    auto own = company.db.get("SELECT * FROM forge_pr_feedback WHERE repo_id='501' AND item_id='901'");
    assert(own["self_authored"] == 1 && own["pr_number"] == 4 && own["path"] == "a.d" && own["line"] == 3 && own["association"] == "OWNER");

    // Behind a gate, a draft is not marked ready until the checks pass on its head: all of them where the repository names none, else those it names.
    // And a head that is not the one expected is not merged.
    pulls[5] = Kept();
    checks = "failure";
    company.db.run("INSERT INTO forge_ci_projects (project_id,enforced) VALUES (1,1)");
    company.db.run("INSERT INTO ticket_code_refs (ticket_id,repo_url,pr_url,added_by,added_at,updated_by,updated_at) VALUES (?,'https://github.com/acme/app',?,?,?,?,?)", ticket, SECOND, ada, now(), ada, now());
    auto held = outcome(writes.change(ada, session, PullChange(SECOND, Nullable!string.init, Nullable!string.init, Nullable!bool(false))));
    assert(held["status"] == "failed" && held["error"] == "The CI gate needs every GitHub check run to pass on head 0123456789ab before the PR is ready: test (failure).", held.toString);
    company.db.run("INSERT INTO forge_account_ci_requirements VALUES (1,'501','test','github-actions')");
    checks = "failure";
    held = outcome(writes.change(ada, session, PullChange(SECOND, Nullable!string("Again"), Nullable!string.init, Nullable!bool(false))));
    assert(held["error"] == "The CI gate needs every required check to pass on head 0123456789ab before the PR is ready: test (failure)." && pulls[5].draft, held.toString);
    auto wrong = outcome(writes.merge(manu, SessionId.init, Merge(pr: Nullable!string(PR), head: Nullable!string(MOVED))));
    assert(wrong["error"] == "The head is 0123456789ab, not the expected 1111111111ab. Check the new head and merge again.", wrong.toString);

    // A signed-off ticket's draft is marked ready by the host itself, once its checks have passed: tried, then done, and said on the ticket.
    company.db.run("UPDATE tickets SET status='signed_off' WHERE id=?", ticket);
    company.events.emit(Emit(type: "ticket.signed_off", entity: company.refer(ticket), actor: manu, summary: "Signed off",
        payload: Json(["signoff": Json(["mode": Json("manager"), "heads": Json([Json(["pr": Json(SECOND), "head": Json(HEAD)])])])])));
    assert(writes.dueReady().length == 1 && writes.dueReady()[0].number == 5 && writes.dueReady()[0].actor == manu);
    settle();
    assert(pulls[5].draft && writes.dueReady().length == 1 && work.retries.length == 1);
    checks = "success";
    work.retries = null;
    settle();
    assert(!pulls[5].draft && !writes.dueReady().length);
    assert(company.db.get("SELECT state, detail FROM forge_pr_ready WHERE ticket_id=? AND pr=?", ticket, SECOND)["detail"] == "Marked ready.");
    assert(company.db.get("SELECT body FROM ticket_log WHERE ticket_id=? ORDER BY id DESC LIMIT 1", ticket)["body"].get!string
        .startsWith("Serve marked " ~ SECOND ~ " ready for merge through the company forge account: signed off at head 0123456789ab."));
    // A head that moved since the sign-off is held, once.
    company.db.run("DELETE FROM forge_pr_ready");
    pulls[5].head = MOVED;
    settle();
    assert(company.db.get("SELECT state, detail FROM forge_pr_ready")["detail"] == "Head 1111111111ab is not the signed-off 0123456789ab.");
    assert(company.db.get("SELECT type FROM events ORDER BY id DESC LIMIT 1")["type"] == "pr.ready_held");

    // A manager merges at the head read, with the checks passed; the branch goes, the mirror is fetched and the ticket says who merged.
    auto merged = outcome(writes.merge(manu, SessionId.init, Merge(pr: Nullable!string(PR), ticket: Nullable!TicketId(ticket), deleteBranch: true, head: Nullable!string(HEAD))));
    assert(merged["status"] == "ready" && merged["merged"] == true && merged["commit"] == MERGED && merged["branch"] == "ada/app" && merged["branch_deleted"] == true
        && merged["next"] == "Serve advances its mirror now; worktree_fetch shows origin/main at the merge.", merged.toString);
    assert(fetched == ["1:501"] && asked.canFind("DELETE /repos/acme/app/git/refs/heads/ada/app"));
    assert(company.db.get("SELECT body FROM ticket_log WHERE ticket_id=? ORDER BY id DESC LIMIT 1", ticket)["body"].get!string
        == "@manu merged " ~ PR ~ " at head 0123456789ab (merge) through the company forge account, with every required check green on that head. The base branch main is now 89abcdef0123. Linked: T-1 (signed off).");
    auto news = company.db.get("SELECT e.id, e.payload FROM events e WHERE e.type='pr.merged'");
    assert(parseJsonString(news["payload"].get!string)["source"] == "serve" && parseJsonString(news["payload"].get!string)["method"] == "merge");
    assert(company.db.get("SELECT event_id FROM forge_pr_merges WHERE repo_id='501' AND pr_number=4")["event_id"] == news["id"]);
    assert(company.db.get("SELECT body FROM notices WHERE event_id=? AND staff_id=?", news["id"].get!long, ada)["body"].get!string
        .endsWith("Linked: T-1 (signed off). Ticket status is unchanged; a ticket completes when its signed-off heads merge."));
    auto late = outcome(writes.close(manu, SessionId.init, PR));
    assert(late["status"] == "failed" && late["error"] == "The pull request is already merged.");

    // An issue is closed for its reason and told why, in one write; what the company said itself is kept as its own.
    auto closed = outcome(writes.issue(ada, session, IssueChange("https://github.com/acme/app/issues/7", Nullable!string("Not ours"), false, Nullable!CloseReason(CloseReason.notPlanned)), true));
    assert(closed["status"] == "ready" && closed["state"] == "closed" && closed["comment_id"] == 950 && !issueOpen, closed.toString);
    assert(company.db.get("SELECT self_authored, issue_number FROM forge_issue_comments WHERE comment_id='950'")["issue_number"] == 7);
    assert(parseJsonString(wire.asked.filter!(a => a.method == "PATCH" && a.url.canFind("/issues/7")).front.body)["state_reason"] == "not_planned");

    // A signed-off ticket is completed once its pull request is seen merged at the signed-off head. Until then it is read
    // again every few seconds, and what has not changed costs the account nothing.
    void readAgain()
    {
        foreach (ref s; work.seen) s.due = MonoTime.init;
        work.checksDue = null;
        settle();
    }

    const second = company.tickets.create(CreateTicket(by: manu, title: "Sweep", assignee: "ada", project: "store"));
    company.db.run("UPDATE tickets SET status='signed_off' WHERE id=?", second);
    company.events.emit(Emit(type: "ticket.signed_off", entity: company.refer(second), actor: manu, summary: "Signed off",
        payload: Json(["signoff": Json(["mode": Json("manager"), "heads": Json([Json(["pr": Json(SECOND), "head": Json(MOVED)])])])])));
    // The first ticket records a pull request its sign-off does not cover, so no merge completes it.
    const quiet = unchanged;
    assert(company.forgeWatch.landings().map!(l => l.ticket).array == [second] && company.forgeWatch.landings()[0].targets[0].number == 5);
    settle();
    assert(company.tickets.get(second).status == TicketStatus.signedOff && work.seen.length == 1 && unchanged == quiet);
    readAgain();
    assert(unchanged == quiet + 1 && company.tickets.get(second).status == TicketStatus.signedOff);
    pulls[5].open = false;
    pulls[5].merged = true;
    pulls[5].mergedAt = "2026-12-21T00:00:00Z";
    readAgain();
    assert(company.tickets.get(second).status == TicketStatus.done && fetched == ["1:501", "1:501"]);
    const landed = parseJsonString(company.db.get("SELECT payload FROM events WHERE entity_type='ticket' AND entity_id=? ORDER BY id DESC LIMIT 1", second)["payload"].get!string);
    assert(landed["forge"]["merges"][0]["mergeCommit"] == MERGED && landed["forge"]["merges"][0]["key"]["repository"] == "501" && landed["forge"]["merges"][0]["key"]["change"] == "5",
        landed.toString);
    assert(company.db.get("SELECT state FROM forge_accounts WHERE id=1")["state"] == "ok");

    // A sign-off that waits for checks: failed, the ticket goes back to its assignee; offered again, it waits for the check
    // to run anew, and then goes through.
    import headcount.company.tickets : Signoff, SignoffMode;

    enum THIRD = "https://github.com/acme/app/pull/6";
    pulls[6] = Kept();
    const third = company.tickets.create(CreateTicket(by: manu, title: "Polish", assignee: "ada", project: "store"));
    company.db.run("UPDATE tickets SET status='in_progress' WHERE id=?", third);
    const offered = Signoff(SignoffMode.author, "Small", Json([Json(["pr": Json(THIRD), "head": Json(HEAD)])]));
    company.reviews.offerSignoff(third, ada, offered);
    assert(company.forgeWatch.waiting().length == 1 && company.forgeWatch.waiting()[0].required[0].length == 1);
    checks = "failure";
    readAgain();
    auto told = company.db.get("SELECT type, summary FROM events WHERE entity_type='ticket' AND entity_id=? ORDER BY id DESC LIMIT 1", third);
    assert(told["type"] == "ticket.status" && told["summary"] == "CI failed for T-3. Address the failing checks and resubmit: https://github.com/acme/app/runs/1", told.toString);
    assert(!company.forgeWatch.waiting().length && company.tickets.get(third).status == TicketStatus.inProgress);
    company.reviews.offerSignoff(third, ada, offered);
    checks = "success";
    readAgain();
    assert(company.forgeWatch.waiting().length == 1 && company.tickets.get(third).status == TicketStatus.inProgress);
    // What can never pass is said once, when it has lasted: no checks at all, or a head that moved.
    string[] stalled()
    {
        string[] all;
        foreach (row; company.db.all("SELECT summary FROM events WHERE type='ticket.signoff_blocked' AND entity_id=? ORDER BY id", third)) all ~= row["summary"].get!string;
        return all;
    }
    void lasting()
    {
        work.stalls[third.value].lookDue = MonoTime.init;
        readAgain();
        assert(work.stalls[third.value].ways.length == 1);
        foreach (time; 0 .. 2)
        {
            work.stalls[third.value].lookDue = MonoTime.init;
            work.stalls[third.value].since = MonoTime.currTime - STALLED_FOR;
            readAgain();
        }
    }
    checks = "";
    lasting();
    assert(stalled() == ["T-3 waits for CI but cannot be signed off as it is. GitHub reports no checks for " ~ THIRD ~ " at 0123456789ab, and the project's CI gate needs them. "
        ~ "Start them, or give that repository a workflow for pull requests."], stalled().to!string);
    checks = "success";
    pulls[6].head = MOVED;
    lasting();
    assert(stalled().length == 2 && stalled()[1].endsWith(THIRD ~ " moved to 1111111111ab from 0123456789ab. Sign the ticket off again."), stalled().to!string);
    pulls[6].head = HEAD;
    checkRun = 2;
    readAgain();
    assert(company.tickets.get(third).status == TicketStatus.signedOff && !company.forgeWatch.waiting().length && !work.stalls.length);

    // What a review asks of a pull request: a pass marks it ready at the head it covers, a new round returns it to draft,
    // and a head that moved since the pass is left as it is and said so.
    enum FOURTH = "https://github.com/acme/app/pull/7";
    pulls[7] = Kept();
    const fourth = company.tickets.create(CreateTicket(by: manu, title: "Review me", assignee: "ada", project: "store"));
    const requested = company.events.emit(Emit(type: "review.requested", entity: company.refer(fourth), actor: ada, summary: "Review"));
    const reviewCheck = company.db.insert("INSERT INTO items (owner_type,owner_id,kind,text,state,created_by,created_at,updated_at) VALUES ('ticket',?,'check','Review','done',?,?,?)",
        fourth, ada, now(), now());
    company.db.run("INSERT INTO review_rounds (request_event_id,ticket_id,round,requester_id,reviewer_id,item_id,source_id,packet_json,result_json,created_at) VALUES (?,?,1,?,?,?,'src',?,?,?)",
        requested, fourth, ada, manu, reviewCheck, `{"heads":[{"pr":"` ~ FOURTH ~ `","head":"` ~ HEAD ~ `"}]}`, `{"verdict":"pass"}`, now());
    Json asks(string action)
    {
        const id = company.db.insert("INSERT INTO pr_actions (ticket_id,pr,action,request_event_id,actor_id,next_at,created_at) VALUES (?,?,?,?,?,?,?)", fourth, FOURTH, action, requested, manu,
            now(), now());
        settle();
        return company.db.get("SELECT state, detail FROM pr_actions WHERE id=?", id);
    }

    string lastNote() => company.db.get("SELECT body FROM ticket_log WHERE ticket_id=? ORDER BY id DESC LIMIT 1", fourth)["body"].get!string;
    work.behindAt = MonoTime.init;
    auto acted = asks("ready");
    assert(acted["state"] == "done" && acted["detail"] == "Marked ready." && !pulls[7].draft, acted.toString);
    assert(lastNote() == "Host marked " ~ FOURTH ~ " ready for merge: round 1 PASS covers head 0123456789ab.");
    assert(company.db.get("SELECT mutating_at FROM pr_actions ORDER BY id DESC LIMIT 1")["mutating_at"].type == Json.Type.string);
    acted = asks("draft");
    assert(acted["detail"] == "Returned to draft." && pulls[7].draft && lastNote() == "Host returned " ~ FOURTH ~ " to draft for review round 1.");
    pulls[7].head = MOVED;
    acted = asks("ready");
    assert(acted["state"] == "skipped" && acted["detail"] == "Head 1111111111ab is not the reviewed 0123456789ab." && pulls[7].draft, acted.toString);
    assert(lastNote().startsWith(FOURTH ~ " not marked ready: its head 1111111111ab moved since the round 1 PASS (0123456789ab)."));
    // An action whose round is gone does nothing.
    company.db.run("UPDATE review_rounds SET superseded_at=? WHERE ticket_id=?", now(), fourth);
    assert(asks("ready")["detail"] == "A later review round replaced this one.");
    // A pull request far behind the branch it builds on earns its ticket's assignee one call to rebase.
    auto fallen = company.db.get("SELECT behind_by, limit_n, nudged FROM pr_behind WHERE pr=?", FOURTH);
    assert(fallen["behind_by"] == 9 && fallen["limit_n"] == 5 && fallen["nudged"] == 1, fallen.toString);
    assert(company.db.get("SELECT summary FROM events WHERE type='pr.behind' ORDER BY id DESC LIMIT 1")["summary"].get!string
        .startsWith("T-4: " ~ FOURTH ~ " is 9 commits behind main (limit 5). Rebase it onto main."));
    work.behindAt = MonoTime.init;
    settle();
    assert(company.db.get("SELECT COUNT(*) n FROM events WHERE type='pr.behind'")["n"] == 1);

    // Checks that passed do not sign off a ticket whose pull request is closed, targets another branch or is in a repository its
    // project does not link. That is said once, the first two when they have lasted, and the same sign-off goes through when it is put right.
    foreach (i, way; ["closed", "elsewhere", "unlinked"])
    {
        const long number = [8, 9, 3][i];
        const pr = "https://github.com/acme/app/pull/" ~ number.to!string;
        pulls[number] = Kept();
        const waits = company.tickets.create(CreateTicket(by: manu, title: way, assignee: "ada", project: "store"));
        company.db.run("UPDATE tickets SET status='in_progress' WHERE id=?", waits);
        company.reviews.offerSignoff(waits, ada, Signoff(SignoffMode.author, "Small", Json([Json(["pr": Json(pr), "head": Json(HEAD)])])));
        string[] notices()
        {
            string[] all;
            foreach (row; company.db.all("SELECT summary FROM events WHERE type='ticket.signoff_blocked' AND entity_id=? ORDER BY id", waits)) all ~= row["summary"].get!string;
            return all;
        }
        string expected = "T-" ~ waits.to!string ~ " waits for CI but cannot be signed off as it is. ";
        if (way == "unlinked")
        {
            company.forgeAccounts.link(manu, ProjectLink("store", 1, "501"));
            expected ~= "Its project does not link the repository of every pull request it is signed off on, or the GitHub account is disconnected. A manager can put that right in the project's settings.";
        }
        else
        {
            if (way == "closed") pulls[number].open = false;
            else pulls[number].base = "next";
            expected ~= pr ~ (way == "closed" ? " is closed. Reopen it, or offer the ticket again without it." : " targets next. The ticket is signed off once it targets main.");
            readAgain();
            work.stalls[waits.value].since = MonoTime.currTime - STALLED_FOR + 1.minutes;
            readAgain();
            assert(!notices().length);
            work.stalls[waits.value].since -= 1.minutes;
        }
        readAgain();
        readAgain();
        assert(notices() == [expected] && company.tickets.get(waits).status == TicketStatus.inProgress, notices().to!string);
        if (way == "closed") pulls[number].open = true;
        else if (way == "elsewhere") pulls[number].base = "main";
        else company.forgeAccounts.link(manu, ProjectLink("store", 1, "501", Nullable!string("main")));
        readAgain();
        assert(company.tickets.get(waits).status == TicketStatus.signedOff && notices().length == 1, way);
    }

    // A write is judged again when its turn comes: one queued while the account wrote is refused once it only reads, and the forge is not asked.
    auto queued = writes.comment(ada, session, PullComment(SECOND, "Later"));
    company.forgeAccounts.setAccess(manu, 1, company.forgeAccounts.generation(1), ForgeAccess.readOnly);
    const before = asked.length;
    auto revoked = outcome(queued);
    assert(revoked["status"] == "failed" && revoked["error"] == "The forge account for this repository is read-only. A human manager allows writes in Company Settings → Forge accounts."
        && !asked[before .. $].canFind!(k => k.canFind("/comments")), revoked.toString);

    // While many pull requests are read, what is queued is made before the next one is, in the order it was queued. Tried in
    // the reading of what was said on them, and in the round that measures them.
    company.forgeAccounts.setAccess(manu, 1, company.forgeAccounts.generation(1), ForgeAccess.readWrite);
    string pullOf(long n) => "https://github.com/acme/app/pull/" ~ n.to!string;
    static long numberIn(string key)
    {
        import std.regex : ctRegex, matchFirst;

        const m = key.matchFirst(ctRegex!`^GET /repos/acme/app/(?:(?:pulls|issues)/(\d+)|compare/\w+\.\.\.(0{30})?(\w+))`);
        return m.empty ? 0 : m[1].length ? m[1].to!long : m[2].length ? m[3].to!long : 1;
    }

    string[] many;
    foreach (n; 100L .. 120)
    {
        pulls[n] = Kept();
        if (n > 100 && n < 118) pulls[n].head = "0000000000000000000000000000000000000" ~ n.to!string;
        if (n > 100) many ~= pullOf(n);
    }
    const crowded = company.tickets.create(CreateTicket(by: manu, title: "Many", assignee: "ada", project: "store"));
    company.db.run("UPDATE tickets SET status='in_progress', result=? WHERE id=?", many.join(" "), crowded);
    size_t from;
    foreach (reading; ["?per_page=50&page=", "/compare/"])
    {
        work.behindAt = MonoTime.currTime + 10.minutes;
        if (reading == "/compare/")
        {
            foreach (i; 0 .. 10)
                if (company.forgeWatch.feedbackDue(nowMs()).length) settle();
            assert(!company.forgeWatch.feedbackDue(nowMs()).length);
            work.behindAt = MonoTime.init;
        }
        long latest, during, next;
        long left = -1;
        asking = (key) {
            const n = numberIn(key);
            if (n) latest = n;
            if (!during && key.canFind(reading))
            {
                during = latest;
                mail.ask({
                    writes.comment(ada, session, PullComment(pullOf(107), "One"));
                    writes.comment(ada, session, PullComment(pullOf(103), "Two"));
                    company.db.run("INSERT INTO pr_actions (ticket_id,pr,action,request_event_id,actor_id,next_at,created_at) VALUES (?,?,'ready',?,?,?,?)", fourth, FOURTH, requested, manu,
                        now(), now());
                });
            }
            else if (during && !next && n && n != during)
            {
                next = n;
                mail.ask({
                    left = company.db.get("SELECT (SELECT COUNT(*) FROM forge_write_ops WHERE state='pending')+(SELECT COUNT(*) FROM pr_actions WHERE state='pending') n")["n"].get!long;
                });
            }
        };
        from = asked.length;
        settle();
        asking = null;
        assert(next && !left, reading ~ ": " ~ left.to!string ~ " still waited");
        const made = asked[from .. $].filter!(k => k.startsWith("POST ") && k.endsWith("/comments")).array;
        assert(made == ["POST /repos/acme/app/issues/107/comments", "POST /repos/acme/app/issues/103/comments"], made.to!string);
    }

    // The round carries on where it was, a few in each cycle.
    size_t measured() => asked[from .. $].filter!(k => k.canFind("/compare/")).array.length;
    assert(measured() <= BEHIND_PER_CYCLE && work.unmeasured.length > BEHIND_PER_CYCLE);
    // Each pull request is measured for the ticket that names it by then, and told of to whoever has that ticket, at the limit
    // of that moment: one went to another ticket, one is on none, the ticket changed hands and, while 118 is read, the limit is raised.
    const bob = company.org.hire(Hire(handle: "bob", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    const cyd = company.org.hire(Hire(handle: "cyd", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
    foreach (n; 115L .. 120) assert(work.unmeasured.any!(m => m.pr == pullOf(n)), n.to!string);
    const elsewhere = company.tickets.create(CreateTicket(by: manu, title: "Taken over", assignee: "cyd", project: "store"));
    company.db.run("UPDATE tickets SET result=? WHERE id=?", pullOf(116), elsewhere);
    company.db.run("UPDATE tickets SET assignee_id=?, result=? WHERE id=?", bob, many.filter!(pr => pr != pullOf(116) && pr != pullOf(117)).join(" "), crowded);
    asking = (key) {
        if (key == "GET /repos/acme/app/pulls/118") mail.ask({ company.db.run("UPDATE projects SET rebase_behind_limit=20 WHERE id=1"); });
    };
    // A sign-off is not kept waiting for the end of the round.
    const meanwhile = company.tickets.create(CreateTicket(by: manu, title: "Meanwhile", assignee: "ada", project: "store"));
    company.db.run("UPDATE tickets SET status='in_progress' WHERE id=?", meanwhile);
    company.reviews.offerSignoff(meanwhile, ada, Signoff(SignoffMode.author, "Small", Json([Json(["pr": Json(pullOf(100)), "head": Json(HEAD)])])));
    settle();
    assert(work.unmeasured.length && company.tickets.get(meanwhile).status == TicketStatus.signedOff);
    // It gets through every pull request, each one once, and the next round begins only when it is due.
    foreach (i; 0 .. 10)
        if (work.unmeasured.length) settle();
    settle();
    asking = null;
    // The reviewed one was past its limit already, and is not asked about again until it is pushed to.
    assert(!work.unmeasured.length && company.db.get("SELECT COUNT(*) n FROM pr_behind")["n"].get!long == measured() + 1);
    foreach (pr; many)
        if (pr != pullOf(117)) assert(company.db.get("SELECT behind_by FROM pr_behind WHERE pr=?", pr)["behind_by"] == 9, pr);
    // Who was told that a pull request fell behind, and for which ticket.
    string[] toldOf(long n)
    {
        string[] all;
        foreach (row; company.db.all("SELECT n.staff_id, e.entity_id FROM events e JOIN notices n ON n.event_id=e.id WHERE e.type='pr.behind' AND json_extract(e.payload,'$.pr')=?", pullOf(n)))
            all ~= row["staff_id"].get!long.to!string ~ " T-" ~ row["entity_id"].get!long.to!string;
        return all;
    }
    assert(toldOf(115) == [bob.value.to!string ~ " T-" ~ crowded.value.to!string] && toldOf(116) == [cyd.value.to!string ~ " T-" ~ elsewhere.value.to!string],
        toldOf(115).to!string ~ toldOf(116).to!string);
    assert(!company.db.get("SELECT 1 FROM pr_behind WHERE pr=?", pullOf(117)).found && !toldOf(117).length);
    foreach (n; [118L, 119])
        assert(!toldOf(n).length && company.db.get("SELECT limit_n FROM pr_behind WHERE pr=?", pullOf(n))["limit_n"] == 20, n.to!string);

    // A sign-off on several pull requests is read the same way: what is queued while one is read is made before the next, both
    // when their checks are read and when their heads are.
    TicketId waitingFor(string title, const long[] numbers)
    {
        const id = company.tickets.create(CreateTicket(by: manu, title: title, assignee: "ada", project: "store"));
        company.db.run("UPDATE tickets SET status='in_progress' WHERE id=?", id);
        company.reviews.offerSignoff(id, ada, Signoff(SignoffMode.author, "Small", Json(numbers.map!(n => Json(["pr": Json(pullOf(n)), "head": Json(HEAD)])).array)));
        return id;
    }

    // It was signed off, and is out of the way of the next.
    void passed(TicketId id)
    {
        assert(company.tickets.get(id).status == TicketStatus.signedOff, company.tickets.get(id).title);
        company.db.run("UPDATE tickets SET status='done' WHERE id=?", id);
    }

    // Do something once, as the forge is asked for this.
    void during(string request, void delegate() job)
    {
        bool begun;
        asking = (key) {
            if (begun || !key.startsWith(request)) return;
            begun = true;
            mail.ask(job);
        };
        from = asked.length;
        readAgain();
        asking = null;
        assert(begun, request);
    }

    enum CHECKS = "GET /repos/acme/app/commits/" ~ HEAD ~ "/check-runs", READ = "GET /repos/acme/app/pulls/";
    foreach (first; [CHECKS, READ ~ "118"])
    {
        const several = waitingFor("Several", [118, 119]);
        during(first, { writes.comment(ada, session, PullComment(pullOf(105), "During " ~ first)); });
        enum A = READ ~ "118", B = READ ~ "119", WROTE = "POST /repos/acme/app/issues/105/comments";
        const order = asked[from .. $].map!(k => k.startsWith(CHECKS) ? CHECKS : k).filter!(k => [CHECKS, A, B, WROTE].canFind(k)).array;
        const expected = first == CHECKS ? [CHECKS, WROTE, CHECKS, A, B] : [CHECKS, CHECKS, A, WROTE, B];
        assert(order.length >= 5 && order[0 .. 5] == expected, order.to!string);
        passed(several);
    }
    // One closed after it was looked at keeps its ticket from being signed off until it is open again.
    const shut = waitingFor("Shut", [118, 119]);
    during(READ ~ "118", { writes.close(manu, SessionId.init, pullOf(118)); });
    assert(!pulls[118].open && company.tickets.get(shut).status == TicketStatus.inProgress && !work.closed.length);
    readAgain();
    assert(company.tickets.get(shut).status == TicketStatus.inProgress);
    pulls[118].open = true;
    readAgain();
    passed(shut);
    // It is remembered only that long: a close made at any other time leaves nothing behind.
    assert(outcome(writes.close(manu, SessionId.init, pullOf(118)))["status"] == "ready" && !pulls[118].open && !work.closed.length);
    pulls[118].open = true;
    // What is found of a request is not said of the one that replaced it meanwhile.
    const again = waitingFor("Again", [118, 119]);
    pulls[119].open = false;
    readAgain();
    work.stalls[again.value].lookDue = MonoTime.init;
    work.stalls[again.value].since = MonoTime.currTime - STALLED_FOR;
    during(READ ~ "118", {
        company.reviews.offerSignoff(again, ada, Signoff(SignoffMode.author, "Smaller", Json([Json(["pr": Json(pullOf(118)), "head": Json(HEAD)])])));
    });
    assert(!company.db.get("SELECT 1 FROM events WHERE type='ticket.signoff_blocked' AND entity_id=?", again).found && company.tickets.get(again).status == TicketStatus.inProgress);
    readAgain();
    passed(again);
    pulls[119].open = true;

    // What a round costs, and that it finds the same as if each pull request were asked about. With nothing changed it is two
    // requests, however many there are: which are open and at what head, and where the base is.
    enum TIP = "GET /repos/acme/app/git/ref/heads/main";
    string[] round()
    {
        from = asked.length;
        work.behindAt = MonoTime.init;
        do settle();
        while (work.unmeasured.length && company.forgeAccounts.anyReady(nowMs()));
        return asked[from .. $].filter!(k => k == LIST || k == TIP || k.canFind("/compare/") || (k.startsWith(READ) && many.canFind(pullOf(numberIn(k))) && !k.canFind("comments") && !k.canFind("reviews"))).array;
    }

    company.db.run("UPDATE forge_pr_feedback_prs SET due_at=?", nowMs() + 3_600_000);
    size_t compares(const string[] keys) => keys.filter!(k => k.canFind("/compare/")).array.length;
    long[2] behindOf(long n)
    {
        auto row = company.db.get("SELECT behind_by, limit_n FROM pr_behind WHERE pr=?", pullOf(n));
        return [row["behind_by"].get!long, row["limit_n"].get!long];
    }

    size_t nudges() => cast(size_t) company.db.get("SELECT COUNT(*) n FROM events WHERE type='pr.behind'")["n"].get!long;
    const rows = cast(size_t) company.db.get("SELECT COUNT(*) n FROM pr_behind")["n"].get!long;
    assert(rows == many.length); // the reviewed one, and all but the one no ticket names
    round();
    auto cost = round();
    assert(cost == [LIST, TIP], cost.to!string);
    // One is pushed to: it alone is asked about.
    string versus(string base, string head) => "GET /repos/acme/app/compare/" ~ base ~ "..." ~ head ~ "?per_page=1";
    pulls[103].head = "ffffffffffffffffffffffffffffffffffffffff";
    lacking[pulls[103].head] = 3;
    cost = round();
    assert(cost == [LIST, TIP, versus(MERGED, pulls[103].head)] && behindOf(103) == [3L, 20L] && behindOf(104) == [9L, 20L], cost.to!string);
    lacking.remove(pulls[103].head);
    // The base moves: each is asked about, once. It moves again while they are, and the next round finds that.
    tip = BASE ~ "11";
    lacking[BASE ~ "11"] = 12;
    lacking[BASE ~ "12"] = 13;
    asking = (key) { if (key.canFind("/compare/")) tip = BASE ~ "12"; };
    cost = round();
    asking = null;
    assert(cost.length == rows + 2 && compares(cost) == rows && behindOf(103) == [12L, 20L] && behindOf(119) == [12L, 20L], cost.to!string);
    cost = round();
    assert(cost.length == rows + 2 && compares(cost) == rows && behindOf(103) == [13L, 20L] && behindOf(119) == [13L, 20L], cost.to!string);
    // It moves past their limit. Each that somebody is told about is looked at once more first; one closed or pushed since the list was read is not told of as it was.
    size_t toldBefore = nudges();
    tip = BASE ~ "13";
    lacking[tip] = 25;
    asking = (key) {
        if (key != TIP) return; // the list was answered just before
        pulls[104].open = false;
        pulls[105].head = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    };
    cost = round();
    asking = null;
    assert(!company.db.get("SELECT 1 FROM pr_behind WHERE pr=?", pullOf(104)).found && cost.canFind(versus(tip, pulls[105].head)), cost.to!string);
    assert(behindOf(105) == [25L, 20L] && behindOf(119) == [25L, 20L]);
    // Those told of at the lower limit are told of again, as they had come back under the higher one.
    assert(nudges() == toldBefore + rows - 1, (nudges() - toldBefore).to!string);
    // It moves on. As it only grew they are past their limit still, which one request tells for all, and nobody is told twice.
    tip = BASE ~ "14";
    lacking[tip] = 30;
    cost = round();
    assert(cost == [LIST, TIP, versus(BASE ~ "13", BASE ~ "14")] && nudges() == toldBefore + rows - 1, cost.to!string);
    cost = round();
    assert(cost == [LIST, TIP], cost.to!string);
    // Unless the limit is raised over what was last counted.
    company.db.run("UPDATE projects SET rebase_behind_limit=28 WHERE id=1");
    cost = round();
    assert(compares(cost) == rows - 1 && behindOf(119) == [30L, 28L] && nudges() == toldBefore + rows - 1, cost.to!string);
    // It is put back to where it was long before: each is asked about, and comes back under its limit. When it is past it again, they are told again.
    tip = BASE ~ "10";
    lacking[tip] = 4;
    cost = round();
    assert(compares(cost) == rows && behindOf(119) == [4L, 28L] && nudges() == toldBefore + rows - 1, cost.to!string);
    tip = BASE ~ "15";
    lacking[tip] = 40;
    cost = round();
    assert(compares(cost) == rows - 1 && behindOf(119) == [40L, 28L] && nudges() == toldBefore + 2 * (rows - 1), cost.to!string);

    // The limit is lowered while one is compared, and it closes: nobody is told of it.
    void limited(long limit) { company.db.run("UPDATE projects SET rebase_behind_limit=? WHERE id=1", limit); }
    limited(100);
    round();
    assert(behindOf(107) == [40L, 100L] && behindOf(108) == [40L, 100L]);
    pulls[107].head = "cccccccccccccccccccccccccccccccccccccccc";
    size_t heardOf = toldOf(107).length;
    asking = (key) {
        if (!key.canFind("..." ~ pulls[107].head)) return;
        mail.ask({ limited(30); });
        pulls[107].open = false;
    };
    round();
    asking = null;
    assert(toldOf(107).length == heardOf && !company.db.get("SELECT 1 FROM pr_behind WHERE pr=?", pullOf(107)).found);
    // The ticket is given to somebody while one is compared, and it is pushed to: it is told of as it is by then, which is not at all.
    pulls[107].open = true;
    limited(100);
    round();
    limited(30);
    company.db.run("UPDATE tickets SET assignee_id=NULL WHERE id=?", crowded);
    pulls[108].head = "dddddddddddddddddddddddddddddddddddddddd";
    enum PUSHED = "abababababababababababababababababababab";
    lacking[PUSHED] = 2;
    heardOf = toldOf(108).length;
    asking = (key) {
        if (!key.canFind("..." ~ "dddddddd")) return;
        mail.ask({ company.db.run("UPDATE tickets SET assignee_id=? WHERE id=?", bob, crowded); });
        pulls[108].head = PUSHED;
    };
    round();
    asking = null;
    assert(toldOf(108).length == heardOf && behindOf(108) == [2L, 30L] && behindOf(107) == [40L, 30L], behindOf(108).to!string);
    lacking.remove(PUSHED);

    // One that was closed is open again, and the list leaves it out: it is not asked about at once, but found in time.
    pulls[104].open = true;
    unlisted = 104;
    cost = round();
    assert(!cost.canFind(READ ~ "104") && !company.db.get("SELECT 1 FROM pr_behind WHERE pr=?", pullOf(104)).found, cost.to!string);
    work.counted[pullOf(104)].closed = MonoTime.init;
    round();
    assert(behindOf(104) == [40L, 30L]);
    unlisted = 0;

    // The account reaches its limit in the middle of a round: nothing more is asked of the forge until it may be, and then
    // the round goes on with what it had not found out.
    limited(100);
    round();
    tip = BASE ~ "16";
    lacking[tip] = 41;
    allowed = 5;
    cost = round();
    assert(compares(cost) == 6 && work.unmeasured.length == rows - 5, compares(cost).to!string ~ " " ~ work.unmeasured.length.to!string);
    assert(company.db.get("SELECT state FROM forge_accounts WHERE id=1")["state"] == "rate_limited");
    from = asked.length;
    foreach (i; 0 .. 3) settle();
    assert(asked.length == from && work.unmeasured.length == rows - 5);
    // Meanwhile the rounds of another account go on.
    const other = newTokenRef();
    company.forgeAccounts.tokens.put(company.context.id, other, "ghp_other");
    company.forgeAccounts.connectToken(manu, Connection(installation: "user:43", credentialRef: other, repositories: [Linked("acme/other", "502", "main")]), TokenOwner("43", "cat"));
    const theirs = company.db.get("SELECT id FROM forge_accounts WHERE installation_id='user:43'")["id"].get!long;
    company.forgeAccounts.link(manu, ProjectLink("store", theirs, "502", Nullable!string("main")));
    const away = company.tickets.create(CreateTicket(by: manu, title: "Elsewhere", assignee: "cyd", project: "store"));
    enum FAR = "https://github.com/acme/other/pull/7";
    company.db.run("UPDATE tickets SET result=? WHERE id=?", FAR, away);
    foreach (n; 1L .. 3)
    {
        farTip = BASE ~ (20 + n).to!string;
        lacking[farTip] = n;
        work.behindAt = MonoTime.init;
        foreach (i; 0 .. 3) settle();
        auto row = company.db.get("SELECT behind_by FROM pr_behind WHERE pr=?", FAR);
        assert(row.found && row["behind_by"] == n && work.unmeasured.length == rows, row.toString);
    }
    assert(!asked[from .. $].canFind!(k => k.canFind("/acme/app/")));
    // When the first may be asked again, only what it had not found out is.
    allowed = -1;
    from = asked.length;
    company.db.run("UPDATE forge_accounts SET paused_until=0 WHERE id=1");
    foreach (i; 0 .. 10)
        if (work.unmeasured.length) settle();
    assert(!work.unmeasured.length && compares(asked[from .. $]) == rows - 5);
    foreach (pr; many)
        if (pr != pullOf(117)) assert(company.db.get("SELECT behind_by FROM pr_behind WHERE pr=?", pr)["behind_by"] == 41, pr);
    company.db.run("UPDATE tickets SET status='cancelled' WHERE id=?", away);

    // A signed-off ticket that goes back to review while another's pull request is marked ready keeps its own a draft.
    foreach (i; 0 .. 10)
        if (writes.dueReady().length) settle();
    TicketId[2] signed;
    foreach (i, ref id; signed)
    {
        id = company.tickets.create(CreateTicket(by: manu, title: "Signed", assignee: "ada", project: "store"));
        pulls[118 + i].draft = true;
        company.db.run("UPDATE tickets SET status='signed_off' WHERE id=?", id);
        company.events.emit(Emit(type: "ticket.signed_off", entity: company.refer(id), actor: manu, summary: "Signed off",
            payload: Json(["signoff": Json(["mode": Json("manager"), "heads": Json([Json(["pr": Json(pullOf(118 + i)), "head": Json(HEAD)])])])])));
    }
    assert(writes.dueReady().length == 2);
    during(READ ~ "118", { company.db.run("UPDATE tickets SET status='review' WHERE id=?", signed[1]); });
    assert(!pulls[118].draft && pulls[119].draft);

    // A write the forge refuses because it limits the account stays queued, with those behind it. Nothing more is asked meanwhile.
    enum ONE = "POST /repos/acme/app/issues/101/comments", TWO = "POST /repos/acme/app/issues/102/comments";
    string[] posted() => asked[from .. $].filter!(k => k == ONE || k == TWO).array;
    Json statusOf(Json queued) => writes.status(queued["operation"].get!long, manu);
    from = asked.length;
    pulls[103].draft = false;
    failing[ONE] = "limited";
    auto one = writes.comment(ada, session, PullComment(pullOf(101), "First"));
    auto behindIt = writes.comment(ada, session, PullComment(pullOf(102), "Second"));
    auto pinned = writes.merge(manu, SessionId.init, Merge(pr: Nullable!string(pullOf(103)), head: Nullable!string(MOVED)));
    // A merge that names no head could be of another one by then, so it does not wait.
    auto loose = writes.merge(manu, SessionId.init, Merge(pr: Nullable!string(pullOf(103))));
    foreach (i; 0 .. 3) settle();
    foreach (stays; [one, behindIt, pinned])
    {
        const its = statusOf(stays);
        assert(its["status"] == "pending" && its["waits_until"].get!string.endsWith("Z") && its["next"].get!string.startsWith("GitHub limits this account until "), its.toString);
    }
    const unmerged = statusOf(loose);
    assert(unmerged["status"] == "failed" && unmerged["error"].get!string.canFind("nothing was merged"), unmerged.toString);
    assert(posted() == [ONE] && !asked[from .. $].canFind(READ ~ "103"), asked[from .. $].to!string);
    // Asked for again it is the same write, and says that it waits.
    const again2 = writes.comment(ada, session, PullComment(pullOf(101), "First"));
    assert(again2["operation"] == one["operation"] && again2["waits_until"].type == Json.Type.string);
    // Once the limit ends they are made in their order, each once, and whoever waited long is told.
    failing = null;
    company.db.run("UPDATE forge_accounts SET paused_until=0 WHERE id=1");
    company.db.run("UPDATE forge_write_ops SET created_at='2026-01-01T00:00:00.000Z' WHERE id IN (?,?)", one["operation"].get!long, pinned["operation"].get!long);
    foreach (i; 0 .. 2) settle();
    assert(posted() == [ONE, ONE, TWO] && statusOf(one)["status"] == "ready" && statusOf(behindIt)["status"] == "ready", posted().to!string);
    assert(statusOf(pinned)["error"].get!string.canFind("not the expected"), statusOf(pinned).toString);
    auto toldLate = company.db.all("SELECT e.summary, n.staff_id FROM events e JOIN notices n ON n.event_id=e.id WHERE e.type='forge.write_settled' ORDER BY e.id");
    assert(toldLate.length == 2 && toldLate[0]["staff_id"] == ada.value && toldLate[0]["summary"].get!string.canFind("was made") && toldLate[1]["staff_id"] == manu.value
        && toldLate[1]["summary"].get!string.canFind("failed: The head is "), toldLate.to!string);
    // One that is denied fails at once. One of which it is not known whether it was made says so. Neither is made again.
    foreach (how, says; ["denied": "Resource not accessible", "spent": "Resource not accessible", "garbled": "It may have been made", "broken": "It may have been made", "lost": "It may have been made"])
    {
        from = asked.length;
        failing = [ONE: how];
        const its = outcome(writes.comment(ada, session, PullComment(pullOf(101), how)));
        failing = null;
        foreach (i; 0 .. 2) settle();
        assert(its["status"] == "failed" && its["error"].get!string.canFind(says) && posted() == [ONE], how ~ its.toString);
    }
    // What the server does by itself waits as well, and is not given up however often it finds the limit.
    const signedNow = company.tickets.create(CreateTicket(by: manu, title: "Signed while limited", assignee: "ada", project: "store"));
    pulls[110].head = HEAD;
    pulls[110].draft = true;
    pulls[7] = Kept(draft: false);
    company.db.run("UPDATE review_rounds SET superseded_at=NULL WHERE ticket_id=?", fourth);
    company.db.run("UPDATE tickets SET status='signed_off' WHERE id=?", signedNow);
    company.events.emit(Emit(type: "ticket.signed_off", entity: company.refer(signedNow), actor: manu, summary: "Signed off",
        payload: Json(["signoff": Json(["mode": Json("manager"), "heads": Json([Json(["pr": Json(pullOf(110)), "head": Json(HEAD)])])])])));
    company.db.run("INSERT INTO pr_actions (ticket_id,pr,action,request_event_id,actor_id,next_at,created_at) VALUES (?,?,'draft',?,?,?,?)", fourth, FOURTH, requested, manu, now(), now());
    const acts = READ ~ FOURTH["https://github.com/acme/app/pull/".length .. $];
    failing = [READ ~ "110": "limited"];
    from = asked.length;
    foreach (i; 0 .. 2 * (READY_ATTEMPTS + 1))
    {
        // First the review's request meets the limit, which spares the other its own. Then that is made, and the other meets it.
        if (i <= READY_ATTEMPTS) failing[acts] = "limited";
        else
        {
            failing.remove(acts);
            company.db.run("UPDATE pr_actions SET next_at='2099-01-01T00:00:00.000Z' WHERE state='pending'");
        }
        settle();
        work.retries = null;
        company.db.run("UPDATE forge_accounts SET paused_until=0 WHERE id=1");
        auto action = company.db.get("SELECT state, attempts FROM pr_actions ORDER BY id DESC LIMIT 1");
        assert(action["state"] == "pending" && action["attempts"] == 0, action.toString);
        company.db.run("UPDATE pr_actions SET next_at=? WHERE state='pending'", now());
    }
    assert(asked[from .. $].count(READ ~ "110") == READY_ATTEMPTS + 1 && asked[from .. $].count(acts) == READY_ATTEMPTS + 1 && pulls[110].draft && !pulls[7].draft, asked[from .. $].to!string);
    failing = null;
    foreach (i; 0 .. 2) settle();
    assert(!pulls[110].draft && pulls[7].draft && company.db.get("SELECT COUNT(*) n FROM pr_actions WHERE state='pending'")["n"] == 0);

    // The head moves while one is marked ready, and a limit keeps it from being looked at or undone at once. It does not stay ready.
    bool marking;
    company.db.run("DELETE FROM forge_pr_ready WHERE ticket_id=?", signedNow);
    pulls[110].draft = true;
    asking = (key) {
        if (key == "POST /graphql") marking = true;
        if (!marking || key != READ ~ "110") return;
        pulls[110].head = MOVED;
        failing = [key: "limited"];
    };
    settle();
    assert(marking && !pulls[110].draft && work.retries.length == 1);
    asking = null;
    failing = null;
    foreach (ref r; work.retries) r.at = MonoTime.init;
    company.db.run("UPDATE forge_accounts SET paused_until=0 WHERE id=1");
    settle();
    assert(pulls[110].draft && company.db.get("SELECT detail FROM forge_pr_ready WHERE ticket_id=?", signedNow)["detail"] == "Head 1111111111ab is not the signed-off 0123456789ab.");
    // Whoever asks for it is told at once that it may be ready.
    marking = false;
    pulls[5] = Kept();
    asking = (key) {
        if (key == "POST /graphql") marking = true;
        if (!marking || key != READ ~ "5") return;
        pulls[5].head = MOVED;
        failing = ["POST /graphql": "limited"];
    };
    const halfway = outcome(writes.change(manu, SessionId.init, PullChange(SECOND, Nullable!string.init, Nullable!string.init, Nullable!bool(false))));
    asking = null;
    failing = null;
    assert(halfway["status"] == "failed" && halfway["error"].get!string.startsWith("The head moved to 1111111111ab while the PR was marked ready, and it could not be returned to draft: "), halfway.toString);
    assert(company.forgeAccounts.limitedUntil(1, nowMs()) > 0);
    company.db.run("UPDATE forge_accounts SET paused_until=0 WHERE id=1");

    // A limit that comes after the first of two steps does not repeat that step, whatever others did meanwhile.
    void renewed()
    {
        failing = null;
        company.db.run("UPDATE forge_accounts SET paused_until=0");
        company.db.run("UPDATE pr_actions SET next_at=? WHERE state='pending'", now());
        foreach (ref r; work.retries) r.at = MonoTime.init;
    }

    foreach (step; ["POST /graphql", "GET /repos/acme/app/commits/" ~ HEAD ~ "/check-runs?filter=latest&per_page=100"])
    {
        from = asked.length;
        pulls[5] = Kept();
        failing = [step: "limited"];
        auto twofold = writes.change(manu, SessionId.init, PullChange(SECOND, Nullable!string("Mine"), Nullable!string.init, Nullable!bool(false)));
        foreach (i; 0 .. 2) settle();
        assert(statusOf(twofold)["status"] == "pending" && pulls[5].title == "Mine" && pulls[5].draft, statusOf(twofold).toString);
        pulls[5].title = "Theirs";
        renewed();
        settle();
        assert(statusOf(twofold)["status"] == "ready" && pulls[5].title == "Theirs" && !pulls[5].draft, statusOf(twofold).toString);
        assert(asked[from .. $].count("PATCH /repos/acme/app/pulls/5") == 1, asked[from .. $].to!string);
    }
    from = asked.length;
    issueOpen = true;
    failing = ["POST /repos/acme/app/issues/7/comments": "limited"];
    auto closing = writes.issue(manu, SessionId.init, IssueChange("https://github.com/acme/app/issues/7", Nullable!string("Still not ours"), false, Nullable!CloseReason(CloseReason.notPlanned)), true);
    foreach (i; 0 .. 2) settle();
    assert(statusOf(closing)["status"] == "pending" && !issueOpen, statusOf(closing).toString);
    issueOpen = true;
    renewed();
    settle();
    assert(statusOf(closing)["status"] == "ready" && statusOf(closing)["state"] == "open" && issueOpen, statusOf(closing).toString);
    assert(asked[from .. $].count("PATCH /repos/acme/app/issues/7") == 1 && asked[from .. $].count("POST /repos/acme/app/issues/7/comments") == 2, asked[from .. $].to!string);
    // Where a limit refused to mark it ready, the server did not. What a person marks ready meanwhile, at another head, stays so.
    company.db.run("DELETE FROM forge_pr_ready WHERE ticket_id=?", signedNow);
    company.db.run("INSERT INTO pr_actions (ticket_id,pr,action,request_event_id,actor_id,next_at,created_at) VALUES (?,?,'ready',?,?,'2099-01-01T00:00:00.000Z',?)", fourth, FOURTH, requested, manu, now());
    pulls[7] = Kept();
    pulls[110] = Kept();
    from = asked.length;
    failing = ["POST /graphql": "limited"];
    settle();
    assert(work.retries.length == 1 && asked[from .. $].count("POST /graphql") == 1, asked[from .. $].to!string);
    company.db.run("UPDATE forge_accounts SET paused_until=0 WHERE id=1");
    company.db.run("UPDATE pr_actions SET next_at=? WHERE state='pending'", now());
    settle();
    assert(work.retries.length == 1 && asked[from .. $].count("POST /graphql") == 2, asked[from .. $].to!string);
    assert(company.db.get("SELECT 1 FROM pr_actions WHERE state='pending' AND mutating_at IS NULL").found);
    foreach (n; [7L, 110L]) pulls[n] = Kept(head: MOVED, draft: false);
    renewed();
    from = asked.length;
    settle();
    assert(!pulls[7].draft && !pulls[110].draft && !asked[from .. $].canFind("POST /graphql"), asked[from .. $].to!string);
    assert(!work.retries.length && company.db.get("SELECT state FROM pr_actions ORDER BY id DESC LIMIT 1")["state"] == "skipped");

    // Whichever of them meets a limit first, nothing more is asked through that account until it ends.
    foreach (first; [ONE, acts])
    {
        pulls[7] = Kept(draft: false);
        pulls[112] = Kept(draft: false);
        foreach (pr; [FOURTH, pullOf(112)])
            company.db.run("INSERT INTO pr_actions (ticket_id,pr,action,request_event_id,actor_id,next_at,created_at) VALUES (?,?,'draft',?,?,?,?)", fourth, pr, requested, manu, now(), now());
        auto kept101 = first == ONE ? writes.comment(ada, session, PullComment(pullOf(101), "Before the actions")) : Json.undefined;
        from = asked.length;
        failing = [ONE: "limited", acts: "limited"];
        settle();
        if (first == acts) kept101 = writes.comment(ada, session, PullComment(pullOf(101), "After an action"));
        foreach (i; 0 .. 2) settle();
        assert(asked[from .. $] == ["GET /repositories/501", first], asked[from .. $].to!string);
        assert(statusOf(kept101)["status"] == "pending" && statusOf(kept101)["waits_until"].type == Json.Type.string);
        assert(company.db.get("SELECT COUNT(*) n FROM pr_actions WHERE state='pending' AND attempts=0")["n"] == 2);
        renewed();
        settle();
        assert(statusOf(kept101)["status"] == "ready" && pulls[7].draft && pulls[112].draft && asked[from .. $].count(ONE) == (first == ONE ? 2 : 1), asked[from .. $].to!string);
    }

    // The project goes over to another account while a review action reads through the first. A limit the second meets, or was
    // under already, holds the second and not the first.
    company.db.run("INSERT INTO forge_account_repositories (account_id,repo_id,name,base) VALUES (?,'501','acme/app','main')", theirs);
    company.forgeAccounts.setAccess(manu, theirs, company.forgeAccounts.generation(theirs), ForgeAccess.readWrite);
    foreach (already; [false, true])
    {
        foreach (n; [7L, 112L])
        {
            pulls[n] = Kept(draft: false);
            company.db.run("INSERT INTO pr_actions (ticket_id,pr,action,request_event_id,actor_id,next_at,created_at) VALUES (?,?,'draft',?,?,?,?)", fourth, pullOf(n), requested, manu, now(), now());
        }
        during(acts, {
            company.forgeAccounts.link(manu, ProjectLink("store", theirs, "501", Nullable!string("main")));
            if (already) company.db.run("UPDATE forge_accounts SET state='rate_limited', paused_until=? WHERE id=?", nowMs() + 30_000, theirs);
            else failing = ["POST /graphql": "limited"];
        });
        assert(!company.forgeAccounts.limitedUntil(1, nowMs()) && company.forgeAccounts.limitedUntil(theirs, nowMs()) > 0);
        assert(asked[from .. $].count("POST /graphql") == (already ? 0 : 1) && !asked[from .. $].canFind(READ ~ "112"), asked[from .. $].to!string);
        auto bystander = writes.comment(ada, session, PullComment(pullOf(101), "Through the second, " ~ already.to!string));
        const heldAt = asked.length;
        foreach (i; 0 .. 2) settle();
        assert(asked.length == heldAt && statusOf(bystander)["waits_until"].type == Json.Type.string, asked[heldAt .. $].to!string);
        renewed();
        settle();
        assert(pulls[7].draft && pulls[112].draft && statusOf(bystander)["status"] == "ready", statusOf(bystander).toString);
        company.forgeAccounts.link(manu, ProjectLink("store", 1, "501", Nullable!string("main")));
    }

    // A limit after a pull request was opened, or merged, leaves that as it is and says so. It is not done again, and what is queued behind it waits.
    enum OPENS = "POST /repos/acme/app/pulls", MERGES = "PUT /repos/acme/app/pulls/4/merge", DELETES = "DELETE /repos/acme/app/git/refs/heads/ada/app";
    foreach (primary; [OPENS, MERGES])
    {
        const limitedAt = primary == OPENS ? "GET /repos/acme/app/commits/" ~ HEAD ~ "/check-runs?filter=latest&per_page=100" : DELETES;
        if (primary == MERGES) pulls[4] = Kept(draft: false);
        from = asked.length;
        failing = [limitedAt: "limited"];
        auto partly = primary == OPENS ? writes.open(ada, session, OpenPull("app", "Once", "Why", false))
            : writes.merge(manu, SessionId.init, Merge(pr: Nullable!string(PR), deleteBranch: true, head: Nullable!string(HEAD)));
        auto bystander = writes.comment(ada, session, PullComment(pullOf(101), "Behind " ~ primary));
        foreach (i; 0 .. 3) settle();
        const got = statusOf(partly);
        assert(got["status"] == "ready", got.toString);
        if (primary == OPENS) assert(got["number"] == 4 && got["draft"] == true && got["ready_held"].get!string.startsWith("Created as a draft. GitHub "), got.toString);
        else assert(got["merged"] == true && got["branch_deleted"] == false && got["branch_note"].get!string.canFind("secondary rate limit"), got.toString);
        assert(company.forgeAccounts.limitedUntil(1, nowMs()) > 0 && statusOf(bystander)["status"] == "pending" && asked[$ - 1] == limitedAt, asked[from .. $].to!string);
        renewed();
        foreach (i; 0 .. 2) settle();
        assert(statusOf(bystander)["status"] == "ready" && asked[from .. $].count(primary) == 1 && asked[from .. $].count(ONE) == 1, asked[from .. $].to!string);
    }

    // An old build accepted a review packet before checking every recorded pull request.
    // Retain that packet and its actual pending event through later edits and a stale CI response.
    testPosition(company, "reviewer", "Reviewer", PositionId.init, "worker");
    const judge = company.org.hire(Hire(handle: "judge", kind: StaffKind.agent, position: "reviewer", manager: "manu")).id;
    foreach (supersede; [true, false])
    {
        import headcount.company.coderefs : CodeTarget, CodeTargetPatch;
        import headcount.company.reviews : Verdict, VerdictKind;
        import headcount.company.tickets : TicketPatch;

        const id = company.tickets.create(CreateTicket(by: manu, title: "Repair", assignee: "ada", project: "store"));
        company.db.run("UPDATE tickets SET status='review' WHERE id=?", id);
        CodeTarget code = {repo_url: Nullable!string("https://github.com/acme/app"), pr_url: Nullable!string(PR)};
        const covered = company.codeRefs.add(id, ada, code);
        code.pr_url = SECOND;
        const measurement = company.codeRefs.add(id, ada, code);
        const request = company.events.emit(Emit(type: "review.requested", entity: company.refer(id), actor: ada, summary: "Review"));
        const checkId = company.db.insert("INSERT INTO items (owner_type,owner_id,kind,text,state,reviewer_id,created_by,created_at,updated_at) VALUES ('ticket',?,'check','Review','open',?,?,?,?)",
            id, judge, ada, now(), now());
        company.db.run("INSERT INTO review_rounds (request_event_id,ticket_id,round,requester_id,reviewer_id,item_id,source_id,packet_json,created_at) VALUES (?,?,3,?,?,?,'old',?,?)",
            request, id, ada, judge, checkId, `{"heads":[{"pr":"` ~ PR ~ `","head":"` ~ HEAD ~ `"}]}`, now());
        Verdict ok = {verdict: VerdictKind.pass, summary: "Good", report: "Checked the patch."};
        const report = company.reviews.submit(judge, id, 3, "old", ok);
        string statusOfPass() => company.reviews.get(id).signoff_status.get;
        assert(statusOfPass().canFind("Unreviewed") && company.forgeWatch.waitingOn(id).isNull);
        company.codeRefs.remove(id, ada, measurement.id, 1);
        CodeTargetPatch correction;
        correction.title = Change!string.set("Private description");
        company.codeRefs.update(id, ada, covered.id, covered.version_, correction);
        const revised = "ref " ~ covered.id.to!string ~ " revised";
        const removed = "ref " ~ measurement.id.to!string ~ " removed";
        void revise(string body) { company.tickets.update(id, ada, TicketPatch(result: Nullable!string(body))); }
        revise("Private measurement");
        const pending = company.forgeWatch.waitingOn(id).get;
        assert(statusOfPass().canFind("result added") && statusOfPass().canFind(revised) && statusOfPass().canFind(removed));
        assert(!statusOfPass().canFind("Private") && statusOfPass().canFind("Checklist comparison unavailable"));
        assert(company.reviews.submit(judge, id, 3, "old", ok) == report);
        bool acceptCI() => company.forgeWatch.checked(pending, true, Json.emptyArray);
        if (supersede)
        {
            company.tickets.update(id, ada, TicketPatch(status: Nullable!TicketStatus(TicketStatus.inProgress)));
            const previous = company.reviews.get(id, Nullable!long(3));
            assert(previous.superseded && previous.outcome == report);
            assert(previous.signoff_status.get.canFind("superseded") && previous.signoff_status.get.canFind("no longer waits"));
            assert(!acceptCI() && company.reviews.signOff(id).isNull);
            continue;
        }
        revise("Private result " ~ SECOND);
        assert(!acceptCI());
        revise("Private result " ~ PR);
        const extra = company.codeRefs.add(id, ada, code);
        assert(!acceptCI());
        company.codeRefs.remove(id, ada, extra.id, 1);
        company.db.run("UPDATE items SET state='open' WHERE id=?", checkId);
        assert(!acceptCI() && statusOfPass().canFind("open items"));
        company.db.run("UPDATE items SET state='done' WHERE id=?", checkId);
        company.db.run("UPDATE tickets SET owner_id=? WHERE id=?", judge, id);
        assert(!acceptCI() && statusOfPass().canFind("independent"));
        company.db.run("UPDATE tickets SET owner_id=? WHERE id=?", manu, id);
        company.db.run("INSERT INTO forge_account_ci_requirements VALUES (1,'501','other','github-actions')");
        assert(!acceptCI());
        company.db.run("DELETE FROM forge_account_ci_requirements WHERE repo_id='501' AND name='other'");
        assert(acceptCI() && !acceptCI());
        assert(statusOfPass().canFind("completed sign-off") && statusOfPass().canFind("result added") && !statusOfPass().canFind("Private"));
        const audit = company.db.get(`SELECT json_extract(payload,'$.ci.reviewAudit') audit FROM events
            WHERE entity_type='ticket' AND entity_id=? AND type='ticket.signed_off'`, id)["audit"].get!string;
        assert(audit.canFind(revised) && audit.canFind(removed) && !audit.canFind("Private"));
        assert(company.reviews.get(id).outcome == report);
        foreach (kind; ["review.requested", "review.completed", "ticket.ci_pending", "ticket.signed_off"])
            assert(company.db.get("SELECT COUNT(*) n FROM events WHERE entity_type='ticket' AND entity_id=? AND type=?", id, kind)["n"] == 1);
    }

    // Once stopped it starts nothing.
    writes.comment(ada, session, PullComment(SECOND, "Never"));
    work.stop();
    const stoppedAt = asked.length;
    work.readyAt = MonoTime.init;
    work.pass();
    assert(!work.busy && asked.length == stoppedAt && !said.length, said.join("\n"));
}

// A linked issue is kept in step with its ticket.
unittest
{
    import std.algorithm : startsWith;
    import std.file : exists, rmdirRecurse, tempDir;
    import std.path : buildPath;
    import std.uri : decodeComponent;

    import vibe.data.json : parseJsonString;

    import headcount.company : testCompany, testPosition;
    import headcount.company.context : CompanyContext;
    import headcount.company.forgeaccounts : Connection, ForgeAccess, ProjectLink, Linked = Repository, TokenOwner;
    import headcount.company.org : Hire;
    import headcount.company.projects : DefineProject;
    import headcount.company.tickets : CreateTicket;
    import headcount.forge.githubapi : GITHUB_API;
    import headcount.forge.http : Answer, Ask, TestWire;
    import headcount.forge.tokens : newTokenRef, TokenStore;

    auto company = testCompany();
    scope (exit) company.close();
    const root = buildPath(tempDir, "headcount-issuesync-test");
    if (exists(root)) rmdirRecurse(root);
    scope (exit) if (exists(root)) rmdirRecurse(root);
    company.db.context = new CompanyContext(root, "main");
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    company.projects.define(DefineProject(by: manu, slug: "store", name: Nullable!string("Store")));
    testPosition(company, "coder", "Coder", PositionId.init, "worker");
    company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder", manager: "manu"));
    const kept = newTokenRef();
    company.forgeAccounts.tokens = new TokenStore(buildPath(root, "github-credentials"));
    company.forgeAccounts.tokens.put(company.context.id, kept, "ghp_kept");
    company.forgeAccounts.connectToken(manu, Connection(installation: "user:42", credentialRef: kept, repositories: [Linked("acme/app", "501", "main")]), TokenOwner("42", "octo"));
    company.forgeAccounts.link(manu, ProjectLink("store", 1, "501", Nullable!string("main")));
    company.forgeAccounts.setAccess(manu, 1, company.forgeAccounts.generation(1), ForgeAccess.readWrite);

    // An issue on a forge that keeps its labels and its state, and has the repository's labels to make.
    string[] worn = ["bug", "Status:Blocked"], made;
    bool open = true;
    int refuse;
    string[] changes;
    auto wire = new TestWire;
    company.forgeAccounts.wire = wire;
    wire.answer = (Ask a) {
        const key = a.method ~ " " ~ a.url[GITHUB_API.length .. $];
        if (a.method != "GET") changes ~= decodeComponent(key);
        string issue() => `{"id":9001,"number":12,"html_url":"https://github.com/acme/app/issues/12","title":"Crash","body":"","state":"` ~ (open ? "open" : "closed")
            ~ `","state_reason":` ~ (open ? "null" : `"completed"`) ~ `,"labels":` ~ Json(worn.map!(l => Json(l)).array).toString
            ~ `,"user":{"login":"octo"},"created_at":"2026-12-01T00:00:00Z","updated_at":"2026-12-02T00:00:00Z"}`;
        if (key == "GET /repositories/501") return Answer(200, null, `{"id":501,"full_name":"acme/app"}`);
        if (refuse) return Answer(refuse, null, `{}`);
        if (key == "GET /repos/acme/app/issues/12") return Answer(200, null, issue());
        if (key.startsWith("GET /repos/acme/app/issues?state=open")) return Answer(200, ["date": "Wed, 02 Dec 2026 10:00:00 GMT"], "[" ~ issue() ~ "]");
        if (key.startsWith("GET /repos/acme/app/issues")) return Answer(200, null, "[]");
        if (key == "PATCH /repos/acme/app/issues/12")
        {
            open = false;
            return Answer(200, null, issue());
        }
        if (key.startsWith("GET /repos/acme/app/labels/")) return made.canFind(decodeComponent(key["GET /repos/acme/app/labels/".length .. $])) ? Answer(200, null, `{}`) : Answer(404, null, `{}`);
        if (key == "POST /repos/acme/app/labels")
        {
            made ~= parseJsonString(a.body)["name"].get!string;
            return Answer(201, null, `{}`);
        }
        if (key == "POST /repos/acme/app/issues/12/labels")
        {
            worn ~= parseJsonString(a.body)["labels"][0].get!string;
            return Answer(200, null, `[]`);
        }
        if (key.startsWith("DELETE /repos/acme/app/issues/12/labels/"))
        {
            const off = decodeComponent(key["DELETE /repos/acme/app/issues/12/labels/".length .. $]);
            worn = worn.filter!(l => l != off).array;
            return Answer(200, null, `[]`);
        }
        return Answer(404, null, `{"message":"Not Found"}`);
    };

    auto mail = new Mailbox;
    auto work = new ForgeWork(company, mail, (line) {});
    void settle()
    {
        work.readyAt = MonoTime.init;
        work.pass();
        while (work.busy)
        {
            mail.wait(1.seconds);
            mail.drain();
        }
    }

    void move(TicketId ticket, string status)
    {
        company.db.run("UPDATE tickets SET status=? WHERE id=?", status, ticket);
    }

    const ticket = company.tickets.create(CreateTicket(by: manu, title: "Fix the till", assignee: "ada", project: "store", issue_url: "https://github.com/acme/app/issues/12"));

    // An open ticket has no status label: the one the issue wore is taken off, and nothing else of it is touched.
    settle();
    assert(worn == ["bug"] && changes == ["DELETE /repos/acme/app/issues/12/labels/Status:Blocked"] && !company.ticketIssues.stale(long.max).length, changes.join("\n"));

    // Work begun: the label is made in the repository once, and put on the issue.
    move(ticket, "in_progress");
    settle();
    assert(worn == ["bug", "status:in-progress"] && made == ["status:in-progress"] && !company.ticketIssues.stale(long.max).length);
    move(ticket, "review");
    settle();
    assert(worn == ["bug", "status:in-review"] && open);

    // A refusal is told to the ticket once, and tried again later.
    move(ticket, "blocked");
    refuse = 403;
    settle();
    settle();
    const told = company.db.all("SELECT summary FROM events WHERE type='forge.issue.sync_failed'");
    assert(told.length == 1 && told[0]["summary"] == "T-1: GitHub refused issue sync (403). Check the issue and the token's Issues: Read and write permission.");
    assert(company.db.get("SELECT due_at FROM ticket_forge_issues")["due_at"].get!long > nowMs() && worn == ["bug", "status:in-review"]);
    refuse = 0;
    company.db.run("UPDATE ticket_forge_issues SET due_at=0");
    settle();
    assert(worn == ["bug", "status:blocked"]);

    // A limit is no refusal. Nothing more is asked through the account until it ends.
    move(ticket, "review");
    refuse = 429;
    settle();
    assert(company.forgeAccounts.limitedUntil(1, nowMs()) > 0);
    company.db.run("UPDATE ticket_forge_issues SET due_at=0");
    const askedBefore = wire.asked.length;
    settle();
    assert(wire.asked.length == askedBefore && worn == ["bug", "status:blocked"]);
    assert(company.db.get("SELECT summary FROM events WHERE type='forge.issue.sync_failed' ORDER BY id DESC LIMIT 1")["summary"]
        == "T-1: GitHub limits this account for now. Serve will bring the issue in step afterwards.");
    refuse = 0;
    company.db.run("UPDATE ticket_forge_issues SET due_at=0");
    company.db.run("UPDATE forge_accounts SET paused_until=0 WHERE id=1");
    settle();
    assert(worn == ["bug", "status:in-review"]);

    // Done: the status label comes off and the issue is closed as completed.
    move(ticket, "done");
    settle();
    assert(worn == ["bug"] && !open && changes[$ - 1] == "PATCH /repos/acme/app/issues/12" && parseJsonString(wire.asked[$ - 1].body)["state_reason"] == "completed");
    assert(company.db.get("SELECT synced_status FROM ticket_forge_issues")["synced_status"] == "done");

    // A repository someone watches has its issues read: first as they are, then for what has changed since.
    company.forgeFeed.watch(manu, SessionId.init, "acme/app");
    settle();
    auto read = company.db.get("SELECT baselined_at, cursors FROM forge_issue_repos WHERE repo_id='501'");
    assert(read["baselined_at"] == "2026-12-02T10:00:00Z" && company.db.get("SELECT title FROM forge_issues WHERE repo_id='501' AND number=12")["title"] == "Crash", read.toString);
    company.db.run("UPDATE forge_issue_repos SET due_at=0");
    const before = wire.asked.length;
    settle();
    assert(wire.asked[before .. $].any!(a => a.url.canFind("/issues/comments?sort=updated&direction=asc&since=2026-12-02T09%3A59%3A59Z")));
}
