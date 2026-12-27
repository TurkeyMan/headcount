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
 */
module headcount.host.forgework;

import core.atomic : atomicLoad, atomicStore;
import core.time : Duration, hours, minutes, MonoTime, seconds;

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
import headcount.company.pullactions : Action, ACTION_ATTEMPTS, ForgeUnavailable, TicketPulls;
import headcount.company.types;
import headcount.forge : ForgeError;
import headcount.forge.checks : Outcome, verdict;
import headcount.forge.repository : Check, CheckState, Comment, ForgeRefused, MergeMethod, NewComment, NewPull, NoSuchIssue, OpenPulls, Pull, Repository;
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
            string error;
            if (notingCloses && q.kind == "pr_close") closed ~= pullKey(q.repository, q.number);
            try result = run(q);
            catch (Exception e)
            {
                if (isStopped) return;
                error = e.msg;
            }
            on({
                if (error.length) company.forgeWrites.refused(q.id, error);
                else company.forgeWrites.made(q.id, result);
            });
        }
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
        bool changed;
        try
        {
            recheck(q);
            const found = repo.issue(number);
            recheck(q);
            bool open = found.open;
            if (q.kind == "issue_close")
            {
                const wanted = yes(q.args["reopen"]), reason = text(q.args["reason"]).length ? text(q.args["reason"]) : "completed";
                if (open != wanted || (!wanted && found.reason != reason))
                {
                    open = repo.setIssueOpen(number, wanted, wanted ? null : reason).open;
                    changed = true;
                    on({ company.forgeFeed.issueMoved(q.repository, number, open, open ? "reopened" : reason); });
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
            catch (Exception e) held = e.msg;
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
        if (title.type == Json.Type.string || body.type == Json.Type.string)
            pull = repo.editPull(q.number, title.type == Json.Type.string ? Nullable!string(title.get!string) : Nullable!string.init,
                body.type == Json.Type.string ? Nullable!string(body.get!string) : Nullable!string.init);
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
            const after = repo.pull(pull.number);
            if (after.head != pull.head)
            {
                repo.setDraft(pull, true);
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
                catch (Exception e) note = e.msg;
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
            if (retry.attempts && retry.at > MonoTime.currTime) continue;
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

            try
            {
                auto opening = on(() {
                    company.forgeAccounts.requireWritable(d.account);
                    return company.forgeAccounts.opening(d.account, d.repository, true);
                });
                auto repo = opening();
                const pull = repo.pull(d.number);
                if (!pull.open) record("skipped", "The PR is " ~ (pull.merged ? "merged" : "closed") ~ ".");
                else if (pull.head != d.head)
                {
                    record("held", "Head " ~ brief(pull.head) ~ " is not the signed-off " ~ brief(d.head) ~ ".");
                    tell("pr.ready_held", d.pr ~ " not marked ready: its head " ~ brief(pull.head) ~ " moved since sign-off at " ~ brief(d.head)
                        ~ ". After a trivial rebase, review_rebase records the new head; otherwise request a review round.",
                        Json(["pr": Json(d.pr), "signed": Json(d.head), "head": Json(pull.head)]));
                }
                else if (!pull.draft) record("done", "Already ready.");
                else
                {
                    if (on(() => company.forgeWrites.gated(d.repository))) requireGreen(d.account, d.repository, repo, pull, "is ready");
                    repo.setDraft(pull, false);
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
                const attempts = retry.attempts + 1, reason = e.msg.length > 300 ? e.msg[0 .. 300] : e.msg;
                if (attempts < READY_ATTEMPTS) retries[key] = Retry(attempts, MonoTime.currTime + READY_RETRY * attempts);
                else
                {
                    record("failed", reason);
                    tell("pr.action_failed", "Serve could not mark " ~ d.pr ~ " ready for merge: " ~ reason, Json(["pr": Json(d.pr), "head": Json(d.head), "error": Json(reason)]));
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

    // A ticket's pull request, opened through the account its own project reaches it by.
    private Repository reached(TicketId ticket, string pr, bool write, out long number)
    {
        long found;
        auto opening = on(() {
            const reach = company.pullActions.reach(ticket, pr, write);
            found = reach.number;
            return company.forgeAccounts.opening(reach.account, reach.repository, write);
        });
        number = found;
        return opening();
    }

    private void draft(const Action a, bool draft)
    {
        long number;
        auto repository = reached(a.ticket, a.pr, true, number);
        const pull = repository.pull(number);
        if (pull.draft != draft) repository.setDraft(pull, draft);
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
            long number;
            auto repository = reached(a.ticket, a.pr, false, number);
            const view = repository.pull(number);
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
            catch (ForgeUnavailable e)
            {
                if (a.ready && !wasUncertain) on({ company.pullActions.uncertain(a, false); });
                throw e;
            }
            if (a.ready)
            {
                // Ready cannot be made to hold only at one head or one state of the review, so both are looked at again: a
                // round that began or a push that landed meanwhile undoes it at once.
                const after = repository.pull(number);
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
                const message = cast(HeadcountError) e !is null || cast(NoSuchIssue) e !is null ? e.msg
                    : status == 401 || status == 403 || status == 404
                    ? "GitHub refused issue sync (" ~ status.to!string ~ "). Check the issue and the token's Issues: Read and write permission."
                    : "GitHub issue sync could not finish. Serve will retry.";
                on({ company.ticketIssues.failed(s, message, max(nowMs() + SYNC_RETRY, refused is null ? 0 : refused.retryAt)); });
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


enum WHICH = "after";


// Trial, not for merging: what waits, and how long, while 200 pull requests are measured. A request takes 20 ms here and about 470 ms at GitHub.
unittest
{
    import core.thread : Thread;
    import core.time : msecs;
    import std.file : exists, mkdirRecurse, rmdirRecurse, tempDir;
    import std.path : buildPath;
    import std.format : format;
    import std.regex : ctRegex, matchFirst;
    import vibe.data.json : parseJsonString;
    import headcount.company : testCompany, testPosition;
    import headcount.company.context : CompanyContext;
    import headcount.company.events : Emit;
    import headcount.company.forgeaccounts : Connection, ForgeAccess, ProjectLink, Linked = Repository, TokenOwner;
    import headcount.company.forgewrites : PullComment;
    import headcount.company.org : Hire;
    import headcount.company.projects : DefineProject;
    import headcount.company.tickets : CreateTicket, Signoff, SignoffMode;
    import headcount.db : found, now;
    import headcount.forge.githubapi : GITHUB_API;
    import headcount.forge.http : Answer, Ask, TestWire;
    import headcount.forge.tokens : newTokenRef, TokenStore;

    enum HEAD = "0123456789abcdef0123456789abcdef01234567";
    enum SCALE = 23.5;
    string report;
    static struct Case
    {
        long pulls;
        bool flood;
        long joint, every; // how many pull requests one sign-off covers, and the milliseconds between two writes
    }

    foreach (c; [Case(200, false, 5, 300), Case(60, true, 5, 300), Case(5, false, 20, 100)])
    {
        const long COUNT = c.pulls;
        const flood = c.flood;
        auto company = testCompany();
        scope (exit) company.close();
        const root = buildPath(tempDir, "headcount-forgetrial-" ~ WHICH);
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
        company.db.run("INSERT INTO forge_ci_projects (project_id,enforced) VALUES (1,1)");
        company.db.run("INSERT INTO forge_account_ci_requirements VALUES (1,'501','test','github-actions')");
        const home = buildPath(root, "homes", "S-1");
        mkdirRecurse(home);
        const session = SessionId(company.db.insert("INSERT INTO sessions (staff_id,position_id,status,home_dir,created_at,updated_at) VALUES (?,?,'running',?,?,?)", ada, role, home, now(), now()));

        string pullOf(long n) => "https://github.com/acme/app/pull/" ~ n.to!string;
        auto drafts = new bool[COUNT + 1000];
        drafts[] = true;
        shared bool slow;
        shared long baseAt = 999;
        long[] posted, compared; // the working thread's, read once it rests
        auto wire = new TestWire;
        company.forgeAccounts.wire = wire;
        wire.answer = (Ask a) {
            const key = a.method ~ " " ~ a.url[GITHUB_API.length .. $];
            if (atomicLoad(slow)) Thread.sleep(20.msecs);
            if (key == "GET /repositories/501") return Answer(200, null, `{"id":501,"full_name":"acme/app"}`);
            auto m = key.matchFirst(ctRegex!`^(GET|POST) /repos/acme/app/(pulls|issues)/(\d+)(/comments)?$`);
            if (!m.empty)
            {
                const n = m[3].to!long;
                if (m[1] == "POST")
                {
                    posted ~= parseJsonString(a.body)["body"].get!string.to!long;
                    return Answer(201, null, `{"id":` ~ (5000 + posted[$ - 1]).to!string ~ `,"html_url":"https://github.com/acme/app/pull/1#issuecomment-1","user":{"login":"octo"},"body":"Ours",`
                        ~ `"created_at":"2026-12-22T00:00:00Z","updated_at":"2026-12-22T00:00:00Z"}`);
                }
                return Answer(200, null, `{"number":` ~ n.to!string ~ `,"node_id":"PR_` ~ n.to!string ~ `","html_url":"` ~ pullOf(n) ~ `","state":"open","merged":false,"draft":` ~ drafts[n].to!string
                    ~ `,"title":"T","head":{"sha":"` ~ format("%040x", n) ~ `","ref":"ada/app","repo":{"id":501}},"base":{"ref":"main","repo":{"id":501,"default_branch":"main"}}}`);
            }
            if (key == "POST /graphql")
            {
                const sent = parseJsonString(a.body);
                const node = sent["variables"]["id"].get!string, ready = sent["query"].get!string.canFind("markPullRequestReadyForReview");
                drafts[node[3 .. $].to!long] = !ready;
                return Answer(200, null, `{"data":{"` ~ (ready ? "markPullRequestReadyForReview" : "convertPullRequestToDraft") ~ `":{"pullRequest":{"id":"` ~ node ~ `","isDraft":` ~ (!ready).to!string ~ `}}}}`);
            }
            const of = key.canFind("/commits/") ? key["GET /repos/acme/app/commits/".length .. $][0 .. 40] : null;
            if (key.canFind("/check-runs?")) return Answer(200, null, `{"total_count":1,"check_runs":[{"id":1,"name":"test","head_sha":"` ~ of ~ `","html_url":"https://github.com/acme/app/runs/1",`
                ~ `"status":"completed","conclusion":"success","app":{"slug":"github-actions"},"check_suite":{"id":70}}]}`);
            if (key.canFind("/check-suites?")) return Answer(200, null, `{"total_count":1,"check_suites":[{"id":70,"head_sha":"` ~ of
                ~ `","status":"completed","conclusion":"success","updated_at":"2026-12-22T00:00:00Z","latest_check_runs_count":1,"app":{"slug":"github-actions"}}]}`);
            if (key.canFind("/git/ref/heads/main")) return Answer(200, null, `{"object":{"sha":"` ~ format("%040x", atomicLoad(baseAt)) ~ `"}}`);
            if (key.canFind("/pulls?state=open"))
            {
                string[] page;
                const first = (key[key.length - 1 .. $].to!long - 1) * 100 + 1;
                foreach (n; first .. first + 100)
                    if (n <= COUNT) page ~= `{"number":` ~ n.to!string ~ `,"head":{"sha":"` ~ format("%040x", n) ~ `"},"base":{"repo":{"id":501,"default_branch":"main"}}}`;
                return Answer(200, null, "[" ~ page.join(",") ~ "]");
            }
            if (key.canFind("/compare/"))
            {
                import std.string : indexOf;

                const at = key.indexOf("...") + 3;
                compared ~= key[at .. at + 40].to!long(16);
                return Answer(200, null, `{"behind_by":1}`);
            }
            if (key.canFind("?per_page=50&page=")) return Answer(200, null, "[]");
            return Answer(404, null, `{"message":"Not Found"}`);
        };

        string[] many;
        foreach (n; 1 .. COUNT + 1) many ~= pullOf(n);
        const crowded = company.tickets.create(CreateTicket(by: manu, title: "Many", assignee: "ada", project: "store"));
        company.db.run("UPDATE tickets SET status='in_progress', result=? WHERE id=?", many.join(" "), crowded);
        const reviewed = company.tickets.create(CreateTicket(by: manu, title: "Reviewed", assignee: "ada", project: "store"));
        const requested = company.events.emit(Emit(type: "review.requested", entity: company.refer(reviewed), actor: ada, summary: "Review"));
        const item = company.db.insert("INSERT INTO items (owner_type,owner_id,kind,text,state,created_by,created_at,updated_at) VALUES ('ticket',?,'check','Review','done',?,?,?)", reviewed, ada, now(), now());
        company.db.run("INSERT INTO review_rounds (request_event_id,ticket_id,round,requester_id,reviewer_id,item_id,source_id,packet_json,result_json,created_at) VALUES (?,?,1,?,?,?,'src',?,?,?)",
            requested, reviewed, ada, manu, item, `{"heads":[{"pr":"` ~ pullOf(980) ~ `","head":"` ~ format("%040x", 980) ~ `"}]}`, `{"verdict":"pass"}`, now());
        const waits = company.tickets.create(CreateTicket(by: manu, title: "Sign me off", assignee: "ada", project: "store"));
        company.db.run("UPDATE tickets SET status='in_progress' WHERE id=?", waits);
        const several = company.tickets.create(CreateTicket(by: manu, title: "Sign me off with many", assignee: "ada", project: "store"));
        company.db.run("UPDATE tickets SET status='in_progress' WHERE id=?", several);
        Json[] joint;
        foreach (n; 600 .. 600 + c.joint) joint ~= Json(["pr": Json(pullOf(n)), "head": Json(format("%040x", n))]);

        auto mail = new Mailbox;
        string[] said;
        auto work = new ForgeWork(company, mail, (line) { said ~= line; });
        // The host: a pass every few milliseconds, with its pauses scaled like the requests.
        void turn()
        {
            const soon = MonoTime.currTime + 213.msecs;
            if (!work.busy && work.readyAt > soon) work.readyAt = soon;
            work.pass();
            mail.wait(3.msecs);
            mail.drain();
        }

        // What was said on them is read first, so that only the round is measured.
        work.behindAt = MonoTime.currTime + 10.minutes;
        while (company.forgeWatch.feedbackDue(nowMs()).length || work.busy)
        {
            work.readyAt = MonoTime.init;
            turn();
        }
        company.db.run("UPDATE forge_pr_feedback_prs SET due_at=?", nowMs() + 3_600_000);
        atomicStore(slow, true);

        const start = MonoTime.currTime;
        double since(MonoTime at) => (at - start).total!"msecs" / 1000.0 * SCALE;
        work.behindAt = MonoTime.init;
        work.readyAt = MonoTime.init;
        long queued;
        MonoTime[long] queuedAt;
        double[] took;
        MonoTime nextWrite = start + 300.msecs, askedAt;
        double action = -1, signed = -1, together = -1;
        bool asked;
        double ended = -1;
        while (MonoTime.currTime - start < 100.seconds)
        {
            turn();
            const at = MonoTime.currTime;
            void write()
            {
                queued++;
                const made = company.forgeWrites.comment(ada, session, PullComment(pullOf(1 + queued * 7 % COUNT), queued.to!string));
                queuedAt[made["operation"].get!long] = at;
            }
            const going = ended < 0 || together < 0;
            if (going && !flood && at >= nextWrite)
            {
                write();
                nextWrite = at + c.every.msecs;
            }
            if (going && flood)
                while (company.db.get("SELECT COUNT(*) n FROM forge_write_ops WHERE state='pending'")["n"].get!long < 3) write();
            if (!asked && at >= start + 1.seconds)
            {
                asked = true;
                askedAt = at;
                company.db.run("INSERT INTO pr_actions (ticket_id,pr,action,request_event_id,actor_id,next_at,created_at) VALUES (?,?,'ready',?,?,?,?)", reviewed, pullOf(980), requested, manu, now(), now());
                company.reviews.offerSignoff(waits, ada, Signoff(SignoffMode.author, "Small", Json([Json(["pr": Json(pullOf(990)), "head": Json(format("%040x", 990))])])));
                company.reviews.offerSignoff(several, ada, Signoff(SignoffMode.author, "Small", Json(joint)));
            }
            foreach (op; queuedAt.keys)
                if (company.db.get("SELECT state FROM forge_write_ops WHERE id=?", op)["state"] != "pending")
                {
                    took ~= (at - queuedAt[op]).total!"msecs" / 1000.0 * SCALE;
                    queuedAt.remove(op);
                }
            if (asked && action < 0 && company.db.get("SELECT state FROM pr_actions")["state"] != "pending") action = (at - askedAt).total!"msecs" / 1000.0 * SCALE;
            if (asked && signed < 0 && company.tickets.get(waits).status == TicketStatus.signedOff) signed = (at - askedAt).total!"msecs" / 1000.0 * SCALE;
            if (asked && together < 0 && company.tickets.get(several).status == TicketStatus.signedOff) together = (at - askedAt).total!"msecs" / 1000.0 * SCALE;
            if (ended < 0 && company.db.get("SELECT COUNT(*) n FROM pr_behind")["n"].get!long > COUNT) ended = since(at);
            if (ended >= 0 && !queuedAt.length && action >= 0 && signed >= 0 && together >= 0 && !work.busy) break;
        }
        // Let it finish, so that what is counted is whole.
        foreach (i; 0 .. 2000)
        {
            if (!work.busy && company.forgeWrites.pending().isNull) break;
            turn();
        }
        // What another round costs with nothing changed.
        atomicStore(slow, false);
        size_t inRound(size_t from)
        {
            size_t n;
            foreach (a; wire.asked[from .. $])
            {
                const path = a.url[GITHUB_API.length .. $];
                auto one = path.matchFirst(ctRegex!`^/repos/acme/app/pulls/(\d+)$`);
                if (path.canFind("/compare/") || path.canFind("/pulls?state=open") || path.canFind("/git/ref/heads/") || path.canFind("/repositories/")
                    || (!one.empty && (one[1].to!long <= COUNT || one[1] == "980"))) n++;
            }
            return n;
        }

        const firstRound = inRound(0), comparedOnce = compared.length;
        size_t another()
        {
            const from = wire.asked.length;
            work.behindAt = MonoTime.init;
            foreach (i; 0 .. 20_000)
            {
                work.readyAt = MonoTime.init;
                turn();
                static if (__traits(hasMember, ForgeWork, "unmeasured")) const more = work.unmeasured.length != 0;
                else const more = false;
                if (!work.busy && !more && work.behindAt != MonoTime.init) break;
            }
            return inRound(from);
        }

        const same = another();
        atomicStore(baseAt, 998);
        const moved = another();
        const states = company.db.get("SELECT COUNT(*) n FROM forge_write_ops WHERE state<>'ready'")["n"].get!long;
        string order;
        foreach (i, n; posted)
            if (!order.length && n != i + 1) order = format("no, at %d of %d: %s", i, posted.length, posted[i > 3 ? i - 3 : 0 .. i + 4 > $ ? $ : i + 4]);
        if (!order.length) order = posted.length == queued ? "yes" : format("yes, but %d made of %d", posted.length, queued);
        auto times = took.sort.array;
        bool once = comparedOnce == COUNT + 1; // and the reviewed one
        report ~= format("\nTRIAL %s, %d pull requests%s: %d writes, waited median %.1f s, longest %.1f s; review action %.1f s; sign-off %.1f s; sign-off on %d together %.1f s; round %.0f s, %d measured%s; writes in order: %s; not made: %d; log: %s",
            WHICH, COUNT, flood ? ", writes never run out" : format(", a write every %.0f s", c.every / 1000.0 * SCALE), took.length, times.length ? times[$ / 2] : 0, times.length ? times[$ - 1] : 0, action, signed, c.joint, together, ended, comparedOnce, once ? " once each" : "",
            order, states, said);
        report ~= format("\n  TRIAL requests for the round: %d the first time (with what else asked for the repository), %d with nothing changed, %d after the base moved", firstRound, same, moved);
    }
    assert(false, report);
}
