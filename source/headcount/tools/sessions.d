/// Tools for agent sessions and for the review rounds they work on.
module headcount.tools.sessions;

import std.conv : to;
import std.array : join;
import std.typecons : Nullable;

import vibe.data.json : Json;

import headcount.company.control : Seen;
import headcount.company.runtimes : Effort;
import headcount.company.reviews : CriterionAnswer, Finding, Packet, Rebased, ReviewView, Verdict, VerdictKind;
import headcount.company.sessions : SessionCounts, SessionLine;
import headcount.company.types;
import headcount.tools : Caller, doc, optional, RefArg, sessionOf, tool;

alias thisModule = headcount.tools.sessions;

struct SessionsList
{
    @optional bool active_only;
    @doc("Page size, default 30; maximum 200.") Nullable!long limit;
    @doc("Exclusive session ID cursor from the last row of the previous page.") Nullable!RefArg before_id;
}

@tool("sessions_list", "Agent sessions and their state (queued, running, idle, done, failed), newest ID first. Summaries and errors of announcement-private sessions are omitted from this shared list. Default returns at most 30 rows, not the whole population. Page with before_id set to the last returned S-n, until an empty page. Concurrent state changes can alter active_only membership; this is not a snapshot. Use sessions_summary for full durable-state counts.")
SessionLine[] sessionsList(ref Caller c, SessionsList a)
{
    return c.company.sessions.list(a.active_only, a.limit.get(30), a.before_id.isNull ? SessionId.init : SessionId(a.before_id.get.id));
}

@tool("sessions_summary", "Full-population durable database session counts, independent of the sessions_list page limit. Does not observe host capacity, runnable queues, account holds, process liveness or why work is idle. Same organisation-wide visibility as sessions_list; no prompts, tokens or credentials.")
SessionCounts sessionsSummary(ref Caller c)
{
    return c.company.sessions.summary();
}

struct SessionEnd
{
    @doc("What you did and where the outcome is, for your manager") string summary;
}

@tool("session_end", `End your session for good: you have finished (or been told to stop) and have nothing to wait for. Before calling it: any ticket you work is done or cancelled (not merely in "review": a worker in review stays idle to answer the reviewer; with no ticket, or when told to stop, end once the work is delivered), anything worth keeping is in the vault or a granted workdir, and lasting knowledge is in the KB. If you are only waiting on someone, do not call this; just finish your turn and you will be woken when a notice arrives.`)
string sessionEnd(ref Caller c, SessionEnd a)
{
    if (!c.session) fail("Not in an agent session.");
    c.company.sessions.endAfterTurn(c.session, a.summary);
    return "Session will close when this turn ends. Stop here.";
}

private enum LIVE = "S-n, or an agent handle for its live session";
private enum EFFORT = "A reasoning effort reported for the chosen account/model, or null to inherit effort.";

// An effort is a short word; null is always allowed.
private void checkEffort(string tool, Nullable!string effort)
{
    import headcount.company.types : jsLength;

    if (effort.isNull) return;
    if (!effort.get.length) fail("Bad arguments for " ~ tool ~ ": effort: Too small: expected string to have >=1 characters");
    if (effort.get.jsLength > 40) fail("Bad arguments for " ~ tool ~ ": effort: Too big: expected string to have <=40 characters");
}

struct SessionInput
{
    @doc("e.g. S-4") RefArg session;
    string text;
}

@tool("session_input", "Humans only: type text straight into an agent's live session, as if at its terminal. It arrives at once as you speaking (mid-turn if the agent is working, else as its next turn). Only a running or idle session accepts it; it never starts one. Anything others need to see belongs in a conversation.", true)
string sessionInput(ref Caller c, SessionInput a)
{
    if (!a.text.length) fail("Bad arguments for session_input: text: Too small: expected string to have >=1 characters");
    return c.company.control.input(c.staff, SessionId(a.session.id), a.text);
}

struct ExpectedExecution
{
    Nullable!string model, account;
}

struct SessionEffort
{
    @doc(LIVE) RefArg session;
    @doc(EFFORT) Nullable!string effort;
    Nullable!ExpectedExecution expected;
}

@tool("session_effort", "Set a live session’s reasoning effort from its next turn, keeping its model and context. Pass null to clear the session override. For humans, the agent’s managers, or the agent itself.")
Effort sessionEffort(ref Caller c, SessionEffort a)
{
    checkEffort("session_effort", a.effort);
    return c.company.control.setEffort(c.staff, a.session.text, a.effort, a.expected.isNull ? Nullable!Seen.init : Nullable!Seen(Seen(a.expected.get.model, a.expected.get.account)));
}

struct SessionSwitch
{
    @doc(LIVE) RefArg session;
    @doc(`Model id, or "default" for the account's default`) Nullable!string model;
    @doc("Account name; needed to move to the other runtime") Nullable!string account;
    @doc(EFFORT) Nullable!string effort;
    @doc("Cancel the pending swap or handover instead of requesting one; name no model, account or effort with it") @optional bool cancel;
}

@tool("session_switch", "Move a live session to another model or account when its next turn starts, keeping the Headcount session. Gemini changes on the same Antigravity sign-in resume the native session. Across runtimes or Antigravity sign-ins, visible history (messages and tool activity) is translated. A new Antigravity session receives that history in its first prompt, with older exchanges available through record_read when the prompt reaches its size limit. For a cheap fresh start from a brief, use session_handover. To withdraw a swap that has not applied yet, or a handover still waiting for its brief, pass cancel: true alone; asking for exactly the model, account and effort the session runs now also withdraws it. For humans, the agent's managers, or the agent itself.")
string sessionSwitch(ref Caller c, SessionSwitch a)
{
    checkEffort("session_switch", a.effort);
    if (!a.cancel) return c.company.control.requestSwitch(c.staff, a.session.text, a.model, a.account, a.effort);
    if (!a.model.isNull || !a.account.isNull || !a.effort.isNull) fail("Pass cancel alone; it takes no model, account or effort.");
    return c.company.control.cancelSwitch(c.staff, a.session.text);
}

struct SessionHandover
{
    @doc(LIVE) RefArg session;
    @doc(`Model for the new session, or "default"`) Nullable!string model;
    @doc("Account for the new session") Nullable!string account;
    @doc(EFFORT) Nullable!string effort;
    @doc("Anything the agent should know or cover in its brief") Nullable!string note;
}

@tool("session_handover", "Ask a live session to hand over to a fresh session of the same agent (cheap, lower fidelity): the agent writes a brief, a new session starts from it on the target model/account (default: the same), and the old one closes. If the agent's account is out of quota, the host writes the brief instead, with its last messages. The new session can page the old one's record with record_read. Use it to change runtime cheaply, or to shed a long context. For humans, the agent's managers, or the agent itself.")
string sessionHandover(ref Caller c, SessionHandover a)
{
    checkEffort("session_handover", a.effort);
    return c.company.handovers.request(c.staff, a.session.text, a.model, a.account, a.effort, a.note.get(null));
}

struct HandoverGive
{
    @doc("The brief your successor starts from") string brief;
}

@tool("handover_give", "Hand your work over to a fresh session of yourself, with a brief, when asked to (or to start fresh when your context has grown long). A new session starts from the brief on the requested model; this session closes when the turn ends, so stop after calling it. When you were asked to hand over to another agent (staff_handover), the brief goes to them instead, and your work moves to them once they have received it. The brief must stand alone: where things stand, decisions and why, what failed, next steps, files/tickets/chats involved, promises and waits.")
string handoverGive(ref Caller c, HandoverGive a)
{
    if (!c.session) fail("Not in an agent session.");
    const given = c.company.handovers.give(c.session, a.brief);
    if (given.target.length)
        return "Brief sent to " ~ given.target ~ ". Stop here and end your turn. Once they have received it, your tickets and review checks move to them and this session closes; until then start nothing new.";
    return "Handed over to S-" ~ given.to.to!string ~ ". This session closes when the turn ends: stop here.";
}

struct StaffHandover
{
    @doc("The agent handing over") string handle;
    @doc("The live agent taking over") string to;
    @doc("Anything the source should cover in its brief") Nullable!string note;
}

@tool("staff_handover", "Hand an agent's work over to another agent who is at work now (an active, unpaused agent with a live session). The source is asked to write a brief (as with session_handover); it reaches the target as a loud notice in their running session. Once the target has received it, the source's open tickets (assignee, and owner where the source owns them) and open review checks move to the target, and the source's session closes and the source is retired for good. Until then, and if delivery fails, the source keeps everything. Refused when the target is paused, retired or the source itself, or could not independently review a review check it would take over (or reviews a ticket it would be given). For humans and the source's managers.")
string staffHandover(ref Caller c, StaffHandover a)
{
    return c.company.handovers.requestLive(c.staff, a.handle, a.to, a.note.get(null));
}

struct HostPause
{
    bool paused;
}

@tool("host_pause", "Pause or resume all agents at once (humans and managers). Paused: turns in progress finish, then nothing new is delivered or started; notices, messages and queued work wait and go out on resume. Survives host restarts. Agents paused individually with staff_pause stay paused after a global resume.")
string hostPause(ref Caller c, HostPause a)
{
    return c.company.sessions.holdAll(c.staff, a.paused);
}

struct HostRestart
{
    Nullable!bool dry_run;
}

@tool("host_restart", "Gracefully restart the host. Active sessions resume; idle sessions stay idle. Requires management rights. dry_run defaults to true and lists turns that would be interrupted and sessions already queued.")
Json hostRestart(ref Caller c, HostRestart a)
{
    import headcount.tools : requireManager;

    requireManager(c);
    return c.company.host.restart(c.staff, a.dry_run.get(true));
}

struct RecordQueryArgs
{
    @doc("Text or phrase to find in messages and tool activity") string query;
    @doc("Maximum matches on this page") Nullable!long limit;
    @doc("Adjacent entries to include on each side of a match") Nullable!long context;
    @doc("Opaque next_cursor from a previous page with the same query") Nullable!string cursor;
}

@tool("record_query", "Search visible entries across agent session records you can read in this company, including ended sessions. Matches are literal, case-insensitive, in newest-session order. Pass next_cursor back on the same tool connection with the same query to continue, even after an empty page. Results use record_read entry numbers. Batches report when oversized records were skipped; use record_read to inspect a known session directly.")
Json recordQuery(ref Caller c, RecordQueryArgs a)
{
    import std.string : strip;
    import std.uuid : parseUUID;
    import headcount.company.recordsearch : RecordQuery;

    string[] bad;
    const query = a.query.strip;
    if (!query.length) bad ~= "query: Too small: expected string to have >=1 characters";
    else if (query.jsLength > 160) bad ~= "query: Too big: expected string to have <=160 characters";
    void ranged(string name, Nullable!long value, long least, long most)
    {
        if (value.isNull) return;
        if (value.get < least) bad ~= name ~ ": Too small: expected number to be >=" ~ least.to!string;
        else if (value.get > most) bad ~= name ~ ": Too big: expected number to be <=" ~ most.to!string;
    }

    ranged("limit", a.limit, 1, 20);
    ranged("context", a.context, 0, 2);
    if (!a.cursor.isNull)
    {
        try parseUUID(a.cursor.get);
        catch (Exception) bad ~= "cursor: Invalid UUID";
    }
    if (bad.length) fail("Bad arguments for record_query: " ~ bad.join("; "));
    const context = cast(size_t) a.context.get(0);
    return c.company.recordSearch.search(c.staff, RecordQuery(query, cast(size_t) a.limit.get(10), context, a.cursor.get(null))).json(context > 0);
}

struct SessionInterrupt
{
    @doc(LIVE) RefArg session;
    @doc("Completed turn count when the running turn was observed") Nullable!long expected_turns;
}

@tool("session_interrupt", "Stop the turn a live session is running now, at once: the runtime is aborted, possibly part-way through a tool call, and the session goes idle. The turn is not retried and the agent is not paused; the next message carries on in the same session. Anything queued for it meanwhile waits for that message. For humans, the agent's managers, or the agent itself.")
string sessionInterrupt(ref Caller c, SessionInterrupt a)
{
    if (!a.expected_turns.isNull && a.expected_turns.get < 0) fail("Bad arguments for session_interrupt: expected_turns: Too small: expected number to be >=0");
    return c.company.control.interrupt(c.staff, a.session.text, a.expected_turns);
}

struct RecordRead
{
    @doc("e.g. S-12") RefArg session;
    @doc("Entry to start from (0-based); default: the last page") Nullable!long offset;
    @doc("Entries per page (default 40)") Nullable!long limit;
    @doc("Only entries containing this text") Nullable!string find;
}

@tool("record_read", "Read a page of a session's full record (every message, tool call and result, across runtimes), newest last. Use it after a handover to look up detail your brief left out, or to see what a session did. A record is available to its agent, the agent's managers and humans.")
string recordRead(ref Caller c, RecordRead a)
{
    import std.array : join;
    import std.conv : to;
    import headcount.agent.record : page;

    string[] issues;
    if (!a.offset.isNull && a.offset.get < 0) issues ~= "offset: Too small: expected number to be >=0";
    if (!a.limit.isNull && a.limit.get < 1) issues ~= "limit: Too small: expected number to be >=1";
    if (!a.limit.isNull && a.limit.get > 200) issues ~= "limit: Too big: expected number to be <=200";
    if (issues.length) fail("Bad arguments for record_read: " ~ issues.join("; "));
    const id = SessionId(a.session.id);
    const name = "S-" ~ id.to!string;
    void mayRead()
    {
        const s = c.company.sessions.get(id);
        if (!c.company.sessions.mayReadRecord(c.staff, s)) fail("Only a human, @" ~ c.company.org.staff(s.staff_id).handle ~ " or their manager can read " ~ name ~ "'s record.");
    }

    mayRead();
    const history = c.company.records.history(id.value);
    mayRead(); // reading takes a while, and who may read can change meanwhile
    const find = a.find.get(null);
    const found = page(history, a.offset.get(-1), cast(size_t) a.limit.get(40), find);
    if (!found.total) return name ~ " has no record yet" ~ (find.length ? " matching that" : "") ~ ".";
    const header = name ~ ": " ~ found.total.to!string ~ " entries" ~ (find.length ? ` matching "` ~ find ~ `"` : "") ~ ". Page with offset; entries are numbered.";
    return (header ~ found.lines).join("\n\n");
}

struct ReviewPacket
{
    Nullable!string commit, branch, artifact, artifact_sha256;
    Nullable!(string[]) prs;
    Nullable!string brief;
}

struct ReviewRequest
{
    @doc("e.g. T-12") RefArg ticket;
    @doc("What to look at this round. For a follow-up on a reviewed PR, cite the previous PASS round or head and describe the delta") Nullable!string note;
    @doc("For PR review, supply only packet.prs with the PR URLs. The harness pins each head. For work with no PR, supply an exact commit or a retained artifact plus SHA-256. Optional brief. Omit only for legacy chat reviews.")
    Nullable!ReviewPacket packet;
}

@tool("review_request", "Request independent review as assignee, owner or manager; automatic affinity chooses the reviewer. Every non-review item must be done or struck; status becomes review and the assignee stays. The packet is normally just the PR link(s): packet.prs=[url], with an optional one-line note. The harness reads each PR head itself and pins the round to it, so you type no hashes. Only for work with no PR, give an exact commit or a retained artifact plus SHA-256. The reviewer returns one verdict/report/result notice to the requester; use review_get to read it. Duplicate identical pending requests return the existing round. After corrections, enter rework and resubmit the packet for the same reviewer. Keep related follow-up patches on the same open PR and request a new round; stack PRs only when dependent changes deliberately need separate review and merge decisions. Unavailable assigned reviewers need owner action. Omit packet for compatible legacy chat/check reviews. For bounded preparation while implementation stays open, ticket_create a dedicated task with the same owner, yourself as assignee and depends_on pointing to implementation; complete only that deliverable and request its review.")
Awaited!string reviewRequest(ref Caller c, ReviewRequest a)
{
    import std.algorithm : map, startsWith;
    import std.array : join;

    Nullable!Packet packet;
    if (!a.packet.isNull)
    {
        Packet p = {commit: a.packet.get.commit, branch: a.packet.get.branch, artifact: a.packet.get.artifact, artifact_sha256: a.packet.get.artifact_sha256,
            prs: a.packet.get.prs.get(null), brief: a.packet.get.brief};
        const issues = p.check();
        if (issues.length)
            fail("Bad arguments for review_request: " ~ issues.map!(i => i.startsWith("(root)") ? "packet" ~ i["(root)".length .. $] : "packet." ~ i).join("; "));
        packet = p;
    }
    return c.company.reviews.request(c.staff, TicketId(a.ticket.id), a.note.get(null), packet, sessionOf(c));
}

struct ReviewSubmit
{
    @doc("T-n") RefArg ticket;
    long round;
    string source_id;
    VerdictKind verdict;
    string summary;
    Finding[] findings;
    string report;
    Nullable!(CriterionAnswer[]) criteria;
}

@tool("review_submit", "Assigned reviewer only: submit one independent verdict for the exact current structured round/source_id from review_get. Include every actionable finding with P1/P2/P3, location and requested change, plus the full supporting report. If review_get lists criteria for the round (company/project review criteria), answer every one by id in criteria [{id, met, note}]; PASS needs all met, and an unmet one counts as a P2 finding and needs a note. PASS allows only optional P3 findings; changes_requested needs findings or an unmet criterion. The requester and assignee get actionable results. A PASS signs off the ticket and alerts the owner. Exact retries are idempotent; changed verdicts require rework/new review_request. This does not approve Git publication.")
string reviewSubmit(ref Caller c, ReviewSubmit a)
{
    import std.array : join;
    import std.regex : ctRegex, matchFirst;

    string[] issues;
    if (a.round <= 0) issues ~= "round: Too small: expected number to be >0";
    if (a.source_id.matchFirst(ctRegex!`^[a-f0-9]{64}$`).empty) issues ~= "source_id: Invalid string: must match pattern /^[a-f0-9]{64}$/";
    Verdict verdict = {verdict: a.verdict, summary: a.summary, findings: a.findings, report: a.report, criteria: a.criteria.get(null)};
    issues ~= verdict.check();
    if (issues.length) fail("Bad arguments for review_submit: " ~ issues.join("; "));
    return c.company.reviews.submit(c.staff, TicketId(a.ticket.id), a.round, a.source_id, verdict);
}

struct ReviewRebase
{
    @doc("T-n") RefArg ticket;
    @doc("One line on why it is trivial, e.g. \"clean rebase, no conflicts in changed files\"") string note;
}

@tool("review_rebase", "Assignee only: after rebasing a PR whose latest review round PASSED (requested by PR link), record that the rebase is trivial so the PASS carries to the new head. The harness reads each PR head and records old → new with your note on the ticket. The reviewer gets a quiet notice. If the rebase resolved conflicts in changed files or changed behaviour, call review_request for a new (delta) round instead. Merging still needs green CI on the current head.")
Awaited!Rebased reviewRebase(ref Caller c, ReviewRebase a) => c.company.reviews.rebase(c.staff, TicketId(a.ticket.id), a.note, sessionOf(c));

struct TicketSignOff
{
    @doc("T-n") RefArg ticket;
    string reason;
    Nullable!(string[]) prs;
    @doc("true when the work was an assessment with no pull request of its own: PRs its result cites are left as they are") Nullable!bool assessment;
}

@tool("ticket_sign_off", "As the assignee, record why independent review is unnecessary and send the finished work to the owner for landing. Finish all checklist items first. Include PR links so the current heads are recorded; PRs named in the result are recorded too, and marked ready. For an assessment that only cites PRs, set assessment=true instead: none is recorded or touched. This creates no review verdict.")
Awaited!string ticketSignOff(ref Caller c, TicketSignOff a)
{
    import std.string : strip;

    string[] issues;
    if (!a.reason.strip.length) issues ~= "reason: Too small: expected string to have >=1 characters";
    if (a.prs.get(null).length > 12) issues ~= "prs: Too big: expected array to have <=12 items";
    if (issues.length) fail("Bad arguments for ticket_sign_off: " ~ issues[0] ~ (issues.length > 1 ? "; " ~ issues[1] : ""));
    return c.company.reviews.signOffByAuthor(c.staff, TicketId(a.ticket.id), a.reason, a.prs.get(null), sessionOf(c), a.assessment.get(false));
}

struct ReviewGet
{
    @doc("T-n") RefArg ticket;
    Nullable!long round;
}

@tool("review_get", "Read the immutable source packet and full structured review report for a ticket/round. Same all-staff read access as ticket_get. Legacy rounds remain in their linked chat. Reports remain available after sign-off; no automatic expiry.")
ReviewView reviewGet(ref Caller c, ReviewGet a)
{
    if (!a.round.isNull && a.round.get <= 0) fail("Bad arguments for review_get: round: Too small: expected number to be >0");
    return c.company.reviews.get(TicketId(a.ticket.id), a.round);
}

unittest
{
    import std.exception : collectExceptionMsg;

    import vibe.data.json : Json;

    import headcount.company : testCompany;
    import headcount.company.org : Hire;
    import headcount.company.tickets : CreateTicket;
    import headcount.db : now;
    import headcount.tools : allTools;

    auto company = testCompany();
    scope (exit) company.close();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id, ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent)).id;
    auto tools = allTools();
    auto asManu = Caller(company, manu);

    const ticket = company.tickets.create(CreateTicket(by: manu, title: "Write the store"));
    foreach (status; ["done", "idle", "failed"])
        company.db.run("INSERT INTO sessions (staff_id, status, ticket_id, summary, created_at, updated_at) VALUES (?,?,?,?,?,?)", ada, status, status == "idle" ? ticket.value : 0,
            status == "done" ? "Finished" : null, now(), now());

    // Newest first, in pages; the active ones alone.
    auto all = tools.call(asManu, "sessions_list", Json.emptyObject).value;
    assert(all.length == 3 && all[0]["id"] == "S-3" && all[1]["ticket_id"] == "T-1" && all[1]["staff"] == "@ada" && all[2]["summary"] == "Finished");
    auto page = tools.call(asManu, "sessions_list", Json(["limit": Json(1), "before_id": Json("S-3")])).value;
    assert(page.length == 1 && page[0]["id"] == "S-2" && tools.call(asManu, "sessions_list", Json(["active_only": Json(true)])).value.length == 1);
    assert(collectExceptionMsg(tools.call(asManu, "sessions_list", Json(["limit": Json(500)]))) == "Session limit must be an integer from 1 to 200.");
    auto counts = tools.call(asManu, "sessions_summary").value;
    assert(counts["total"] == 3 && counts["active"] == 1 && counts["counts"]["done"] == 1 && counts["counts"]["queued"] == 0 && counts["source"] == "durable_database");

    assert(collectExceptionMsg(tools.call(asManu, "review_get", Json(["ticket": Json("T-1")])))
        == "No structured review packet for this ticket/round. Legacy review findings remain in their linked chat.");

    // A session's record is read by people, its agent and the agent's managers, a page at a time.
    {
        import std.file : exists, rmdirRecurse, tempDir;
        import std.path : buildPath;
        import headcount.agent : Turnlet;
        import headcount.company.context : CompanyContext;

        const root = buildPath(tempDir, "headcount-record-tools-test");
        if (exists(root)) rmdirRecurse(root);
        scope (exit) rmdirRecurse(root);
        company.db.context = new CompanyContext(root);
        scope (exit) company.db.context = null;
        const bea = company.org.hire(Hire(handle: "bea", kind: StaffKind.agent)).id;
        auto asBea = Caller(company, bea), asAda_ = Caller(company, ada);
        assert(tools.call(asAda_, "record_read", Json(["session": Json("S-1")])).value == "S-1 has no record yet.");
        company.records.addGemini(1, "g-1", [Turnlet.said("user", "Write the store"), Turnlet.call("q1", "read_file", `{"path":"a.d"}`), Turnlet.result("q1", "read_file", "module a;"),
            Turnlet.said("assistant", "Done")]);
        assert(tools.call(asManu, "record_read", Json(["session": Json("S-1")])).value
            == "S-1: 4 entries. Page with offset; entries are numbered.\n\n#1 user: Write the store\n\n#2 call read_file {\"path\":\"a.d\"}\n\n#3 result read_file: module a;\n\n#4 assistant: Done");
        assert(tools.call(asAda_, "record_read", Json(["session": Json("S-1"), "find": Json("MODULE"), "limit": Json(1)])).value
            == "S-1: 1 entries matching \"MODULE\". Page with offset; entries are numbered.\n\n#3 result read_file: module a;");
        assert(tools.call(asAda_, "record_read", Json(["session": Json("S-1"), "offset": Json(3)])).value.get!string[$ - 18 .. $] == "#4 assistant: Done");
        assert(tools.call(asAda_, "record_read", Json(["session": Json("S-1"), "find": Json("nothing")])).value == "S-1 has no record yet matching that.");
        assert(collectExceptionMsg(tools.call(asBea, "record_read", Json(["session": Json("S-1")]))) == "Only a human, @ada or their manager can read S-1's record.");
        assert(collectExceptionMsg(tools.call(asManu, "record_read", Json(["session": Json("S-1"), "limit": Json(201)])))
            == "Bad arguments for record_read: limit: Too big: expected number to be <=200");
    }

    // Directing a session: typing is for people, and the session may be named by its agent.
    auto asAda = Caller(company, ada);
    assert(collectExceptionMsg(tools.call(asAda, "session_input", Json(["session": Json("S-1"), "text": Json("hi")]))).length);
    assert(collectExceptionMsg(tools.call(asManu, "session_interrupt", Json(["session": Json("ada"), "expected_turns": Json(-1)])))
        == "Bad arguments for session_interrupt: expected_turns: Too small: expected number to be >=0");
    assert(collectExceptionMsg(tools.call(asManu, "session_switch", Json(["session": Json("S-1"), "cancel": Json(true), "model": Json("default")])))
        == "Pass cancel alone; it takes no model, account or effort.");
    assert(collectExceptionMsg(tools.call(asManu, "session_effort", Json(["session": Json("S-1"), "effort": Json("")])))
        == "Bad arguments for session_effort: effort: Too small: expected string to have >=1 characters");

    assert(collectExceptionMsg(tools.call(asManu, "review_submit", Json(["ticket": Json("T-1"), "round": Json(0), "source_id": Json("abc"), "verdict": Json("pass"), "summary": Json(" "),
        "findings": Json([Json(["priority": Json("P3"), "location": Json("a.d:1"), "change": Json("Rename it")])]), "report": Json("Read all of it.")])))
        == "Bad arguments for review_submit: round: Too small: expected number to be >0; source_id: Invalid string: must match pattern /^[a-f0-9]{64}$/; "
        ~ "summary: Too small: expected string to have >=1 characters");
    assert(collectExceptionMsg(tools.call(asManu, "review_rebase", Json(["ticket": Json("T-1"), "note": Json("clean")]))) == "Only the active assignee of T-1 can record a rebase of its reviewed PR.");
    assert(collectExceptionMsg(tools.call(asManu, "ticket_sign_off", Json(["ticket": Json("T-1"), "reason": Json("  ")])))
        == "Bad arguments for ticket_sign_off: reason: Too small: expected string to have >=1 characters");
    assert(collectExceptionMsg(tools.call(asManu, "ticket_sign_off", Json(["ticket": Json("T-1"), "reason": Json("Docs only")]))) == "Only the active assignee can sign off without independent review.");

    // A review packet is checked field by field before anything is asked of a forge.
    assert(collectExceptionMsg(tools.call(asManu, "review_request", Json(["ticket": Json("T-1"), "packet": Json(["commit": Json("abc"), "prs": Json([Json("nonsense")])])])))
        == "Bad arguments for review_request: packet.commit: Invalid string: must match pattern /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/; packet.prs.0: Invalid URL; packet.prs.0: Use HTTP(S) PR references; "
        ~ "packet: For PR review, send only packet.prs. The harness pins each head. Omit commit, branch, artifact and artifact_sha256.");
    assert(collectExceptionMsg(tools.call(asManu, "review_request", Json(["ticket": Json("T-1"), "packet": Json.emptyObject])))
        == "Bad arguments for review_request: packet: Provide PR link(s), or for work with no PR an exact commit or artifact ID plus SHA-256");
    assert(collectExceptionMsg(tools.call(asManu, "review_request", Json(["ticket": Json("T-1")])))
        == `There is no "reviewer" worker pool to take a review from. Ask a manager to define one (position_define kind "worker").`);
}
