/**
 * Landings: reviewed commits queued for the host to check and publish to master.
 *
 * A landing is bound to three things a reviewer saw, named exactly: the commit, the master it was made on,
 * and the tree that results. The reviewer approves that tuple; a manager asks for it to land; the host
 * checks that nothing has changed since, before and while it publishes. When the author rebases without
 * conflict they may assert the new tuple, and the approval is carried across once the host has verified
 * the two changes are the same.
 *
 * Nothing here touches Git. This keeps the records and judges them.
 */
module headcount.company.landings;

import std.algorithm : all, any, canFind;
import std.ascii : isDigit;
import std.conv : to;
import std.typecons : Nullable;

import vibe.data.json : Json, parseJsonString;

import headcount.db : DB, found, now;
import headcount.company : Company;
import headcount.company.events : Emit;
import headcount.company.tickets : ItemPatch;
import headcount.company.types;

/// The commit a landing publishes, the master it was reviewed on, and the tree that results.
struct LandingTuple
{
    string commit, base, tree;
}

/// Where a landing stands.
enum LandingState : string
{
    queued = "queued",
    checking = "checking",
    publishing = "publishing",
    restartPending = "restart_pending",
    restartFailed = "restart_failed",
    succeeded = "succeeded",
    failed = "failed",
    blocked = "blocked",
}

/// What else changes with a landing's state.
struct LandingChange
{
    string candidate; /// the commit the host made to publish
    string publicationBase; /// the master it publishes onto
    bool notifyAssignee;
    string syncDestination;
}

private enum REF = "refs/heads/master";

private string verdictOf(LandingTuple t) => "PASS land master " ~ t.commit ~ " " ~ t.base ~ " " ~ t.tree;

final class Landings
{
    private Company company;
    private DB db;

    /// Set by the host when master follows the forge: then nothing lands here, and reviewed work is merged there.
    bool followsForge;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    private void manager(StaffId by)
    {
        const staff = company.org.staff(by);
        if (staff.status != StaffStatus.active || !company.org.canManage(staff)) fail("An active manager must request the landing.");
    }

    // The review a check stands for: the latest reviewed check of its ticket, in the round last requested, by someone independent of the work.
    private static struct Review
    {
        ItemId item;
        string state;
        Nullable!string outcome;
        string stamp; /// when the check last changed
        TicketId ticket;
        string ticketStatus;
        StaffId owner;
        Nullable!StaffId assignee;
        StaffId reviewer;
        EventId requested; /// the event that asked for the round
        long round;
        Nullable!long approval; /// the event that approved a landing on it
    }

    private Review assignedReview(ItemId item)
    {
        auto r = db.get("SELECT i.*, t.id AS ticket_id, t.status AS ticket_status, t.owner_id AS owner_id, t.assignee_id, e.id AS review_event_id, "
            ~ "json_extract(e.payload, '$.reviewer') AS round_reviewer, json_extract(e.payload, '$.round') AS round FROM items i JOIN tickets t ON i.owner_type='ticket' AND i.owner_id=t.id "
            ~ "JOIN events e ON e.id=(SELECT MAX(id) FROM events WHERE entity_type='ticket' AND entity_id=t.id AND type='review.requested') "
            ~ "WHERE i.id=? AND i.id=(SELECT MAX(id) FROM items WHERE owner_type='ticket' AND owner_id=t.id AND reviewer_id IS NOT NULL)", item);
        bool current = r.found && r["kind"] == "check" && ["review", "signed_off", "done"].canFind(r["ticket_status"].get!string) && r["reviewer_id"].type == Json.Type.int_
            && r["round_reviewer"] == r["reviewer_id"] && r["round"].type == Json.Type.int_ && r["reviewer_id"] != r["owner_id"] && r["reviewer_id"] != r["assignee_id"];
        if (!current) fail("This check does not have a current independent review round.");
        return Review(item, r["state"].get!string, r["outcome"].type == Json.Type.string ? Nullable!string(r["outcome"].get!string) : Nullable!string.init, r["updated_at"].get!string,
            TicketId(r["ticket_id"].get!long), r["ticket_status"].get!string, StaffId(r["owner_id"].get!long),
            r["assignee_id"].type == Json.Type.int_ ? Nullable!StaffId(StaffId(r["assignee_id"].get!long)) : Nullable!StaffId.init, StaffId(r["reviewer_id"].get!long),
            EventId(r["review_event_id"].get!long), r["round"].get!long, r["landing_approval_id"].type == Json.Type.int_ ? Nullable!long(r["landing_approval_id"].get!long) : Nullable!long.init);
    }

    private static void sound(LandingTuple t)
    {
        static bool oid(string s) => s.length == 40 && s.all!(c => isDigit(c) || (c >= 'a' && c <= 'f'));
        if (!oid(t.commit) || !oid(t.base) || !oid(t.tree) || t.commit == t.base)
            fail("Supply three full SHA-1 object IDs and a commit different from the expected master HEAD.");
    }

    private bool inReviewPool(StaffId who)
    {
        return company.org.seatsOf(who).any!(p => p.slug == "reviewer" && p.kind == PositionKind.worker);
    }

    // A structured round's pass is evidence, never an approval to publish: it is checked again at approval and at publication.
    // False for a round from before rounds were structured, which keeps its check and verdict.
    private bool structured(const Review review, string commit)
    {
        auto round = db.get("SELECT * FROM review_rounds WHERE request_event_id=?", review.requested);
        if (!round.found) return false;
        const reviewer = company.org.staff(review.reviewer);
        auto completed = round["result_event_id"].type == Json.Type.int_
            ? db.get("SELECT id,actor_id,payload FROM events WHERE id=? AND type='review.completed'", round["result_event_id"].get!long) : Json.undefined;
        const evidence = completed.found ? parseJsonString(completed["payload"].get!string) : Json.emptyObject;
        const result = round["result_json"].type == Json.Type.string ? parseJsonString(round["result_json"].get!string) : Json.emptyObject;
        const packet = parseJsonString(round["packet_json"].get!string);
        const holds = round["superseded_at"].type != Json.Type.string && round["item_id"].get!long == review.item.value && round["reviewer_id"].get!long == review.reviewer.value
            && round["round"].get!long == review.round && round["requester_id"].get!long != reviewer.id.value && reviewer.kind == StaffKind.agent && reviewer.status == StaffStatus.active
            && inReviewPool(reviewer.id) && result["verdict"] == Json("pass") && completed.found && completed["actor_id"].get!long == reviewer.id.value
            && evidence["request_event_id"] == Json(review.requested.value) && evidence["source_id"] == round["source_id"]
            && (packet["commit"].type != Json.Type.string || !packet["commit"].get!string.length || packet["commit"].get!string == commit);
        if (!holds) fail("The current structured PASS, reviewer and exact source must match this explicit landing approval.");
        return true;
    }

    /// The reviewer of the current round approves an exact landing. Marks the review check done.
    Json approve(StaffId by, ItemId item, long round, LandingTuple t)
    {
        sound(t);
        return db.tx({
            const review = assignedReview(item);
            if (review.reviewer != by || company.org.staff(by).status != StaffStatus.active) fail("Only the active assigned reviewer can approve a landing.");
            if (review.round != round || !["review", "signed_off"].canFind(review.ticketStatus) || review.state == "struck") fail("This approval must name the current requested review round.");
            const verdict = verdictOf(t);
            // Only this transition may stamp a structured round's check; the ordinary way of setting an item refuses it.
            if (structured(review, t.commit))
                db.run("UPDATE items SET state='done', outcome=?, updated_by=?, updated_at=?, landing_approval_id=NULL WHERE id=?", verdict, by, now(), item);
            else company.tickets.setItem(item, by, ItemPatch(state: Nullable!ItemState(ItemState.done), outcome: verdict));
            const approval = company.events.emit(Emit(type: "landing.approved", entity: company.refer(item), actor: by,
                summary: "Review round " ~ review.round.to!string ~ " approved commit " ~ t.commit ~ " on master",
                payload: Json(["review_event_id": Json(review.requested.value), "round": Json(review.round), "ref": Json(REF), "commit": Json(t.commit), "base": Json(t.base),
                    "tree": Json(t.tree)])));
            db.run("UPDATE items SET landing_approval_id=? WHERE id=?", approval, item);
            return Json(["approval": Json(approval.value), "round": Json(review.round), "verdict": Json(verdict)]);
        });
    }

    private static struct Approved
    {
        long event;
        string verdict;
        LandingTuple tuple;
    }

    // The approval standing on a review: of the tuple expected, or else of whichever it names.
    private Approved approved(const Review review, Nullable!LandingTuple expected = Nullable!LandingTuple.init)
    {
        auto event = review.approval.isNull ? Json.undefined
            : db.get("SELECT id,actor_id,payload FROM events WHERE id=? AND type='landing.approved' AND entity_type='item' AND entity_id=?", review.approval.get, review.item);
        const evidence = event.found ? parseJsonString(event["payload"].get!string) : Json.emptyObject;
        if (!expected.isNull) structured(review, expected.get.commit);
        string part(string key) => evidence[key].type == Json.Type.string ? evidence[key].get!string : null;
        const t = expected.isNull ? LandingTuple(part("commit"), part("base"), part("tree")) : expected.get;
        const verdict = verdictOf(t);
        const stands = event.found && t.commit.length && event["actor_id"].get!long == review.reviewer.value && review.state == "done" && review.outcome == Nullable!string(verdict)
            && evidence["review_event_id"] == Json(review.requested.value) && evidence["round"] == Json(review.round) && part("ref") == REF && part("commit") == t.commit
            && part("base") == t.base && part("tree") == t.tree;
        if (!stands) fail("The assigned reviewer must approve the exact commit and current round with land_review.");
        if (expected.isNull) structured(review, t.commit);
        return Approved(event["id"].get!long, verdict, t);
    }

    private void carrier(const Review review)
    {
        const reviewer = company.org.staff(review.reviewer);
        if (reviewer.status != StaffStatus.active || reviewer.kind != StaffKind.agent || !inReviewPool(reviewer.id)) fail("Carry-forward requires an active reviewer from the reviewer pool.");
    }

    /// The ticket's assignee, having rebased without resolving any conflict, asserts the new tuple. The host still verifies the two changes are the same before it publishes.
    Json assertRebase(StaffId by, ItemId item, LandingTuple t, bool conflictFree)
    {
        sound(t);
        if (!conflictFree) fail("Conflict resolution requires review of the resolution delta.");
        return db.tx({
            const review = assignedReview(item);
            if (review.assignee != Nullable!StaffId(by) || company.org.staff(by).status != StaffStatus.active) fail("Only the active ticket assignee can assert a rebase.");
            carrier(review);
            const was = approved(review);
            if (t.base == was.tuple.base || t.commit == was.tuple.commit) fail("A carried approval requires a new master base and rebased commit.");
            const id = company.events.emit(Emit(type: "landing.rebase_asserted", entity: company.refer(item), actor: by, explicitOnly: true,
                summary: "T-" ~ review.ticket.value.to!string ~ " conflict-free rebase asserted for check #" ~ item.value.to!string ~ ", round " ~ review.round.to!string ~ ". Commit " ~ t.commit
                    ~ ", base " ~ t.base ~ ", tree " ~ t.tree ~ ".",
                payload: Json(["review_event_id": Json(review.requested.value), "approval_event_id": Json(was.event), "ref": Json(REF), "commit": Json(t.commit), "base": Json(t.base),
                    "tree": Json(t.tree), "conflict_free": Json(true)])));
            return Json(["assertion": Json(id.value)]);
        });
    }

    // The approval carried across an asserted rebase to a new tuple.
    private Approved carried(const Review review, LandingTuple t, long assertion, StaffId requester)
    {
        carrier(review);
        if (review.reviewer == requester) fail("The reviewer cannot request their own carried landing.");
        auto event = db.get("SELECT id,actor_id,payload FROM events WHERE id=? AND type='landing.rebase_asserted' AND entity_type='item' AND entity_id=?", assertion, review.item);
        const evidence = event.found ? parseJsonString(event["payload"].get!string) : Json.emptyObject;
        const stands = event.found && !review.assignee.isNull && event["actor_id"].get!long == review.assignee.get.value
            && company.org.staff(StaffId(event["actor_id"].get!long)).status == StaffStatus.active && evidence["conflict_free"] == Json(true) && evidence["ref"] == Json(REF)
            && evidence["review_event_id"] == Json(review.requested.value) && !review.approval.isNull && evidence["approval_event_id"] == Json(review.approval.get)
            && evidence["commit"] == Json(t.commit) && evidence["base"] == Json(t.base) && evidence["tree"] == Json(t.tree);
        if (!stands) fail("The current assignee must assert this exact conflict-free rebase.");
        return approved(review);
    }

    /// A manager queues a reviewed commit to land, by the tuple its reviewer approved or by an asserted rebase of it.
    Json request(StaffId by, ItemId item, LandingTuple t, Nullable!long rebaseAssertion = Nullable!long.init)
    {
        manager(by);
        sound(t);
        return db.tx({
            if (followsForge) fail("GitHub master is the integration source. Merge the reviewed PR on GitHub.");
            const review = assignedReview(item);
            const standing = rebaseAssertion.isNull ? approved(review, Nullable!LandingTuple(t)) : carried(review, t, rebaseAssertion.get, by);
            const time = now();
            const id = db.insert("INSERT INTO landings (requester_id,review_item_id,review_event_id,review_stamp,reviewer_id,verdict,approval_event_id,rebase_assertion_id,commit_id,base_id,"
                ~ "tree_id,review_base_id,state,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'queued',?,?)", by, item, review.requested, review.stamp, review.reviewer, standing.verdict,
                standing.event, rebaseAssertion, t.commit, t.base, t.tree, t.base, time, time);
            auto landing = status(by, id);
            company.events.emit(Emit(type: "landing.queued", entity: company.refer(Entity.landing, id), actor: by, summary: "Landing " ~ id.to!string ~ " queued for master", payload: landing));
            return landing;
        });
    }

    /// A landing as stored, for whoever asked for it or a manager.
    Json status(StaffId by, long id)
    {
        auto row = db.get("SELECT * FROM landings WHERE id=?", id);
        if (!row.found || (row["requester_id"].get!long != by.value && !company.org.canManage(company.org.staff(by)))) fail("No accessible landing with that ID.");
        return row;
    }

    /**
     * Whether a queued landing still stands on the review it was asked with. Throws when anything has moved.
     * Returns the tuple first approved when the landing carries an approval across a rebase, for the host to compare.
     */
    Nullable!LandingTuple verify(long id)
    {
        auto row = db.get("SELECT * FROM landings WHERE id=?", id);
        const requester = StaffId(row["requester_id"].get!long);
        manager(requester);
        const t = LandingTuple(row["commit_id"].get!string, row[row["review_base_id"].type == Json.Type.string ? "review_base_id" : "base_id"].get!string, row["tree_id"].get!string);
        const review = assignedReview(ItemId(row["review_item_id"].get!long));
        const carries = row["rebase_assertion_id"].type == Json.Type.int_;
        const standing = carries ? carried(review, t, row["rebase_assertion_id"].get!long, requester) : approved(review, Nullable!LandingTuple(t));
        if (Json(standing.event) != row["approval_event_id"] || review.requested.value != row["review_event_id"].get!long || review.reviewer.value != row["reviewer_id"].get!long
            || standing.verdict != row["verdict"].get!string) fail("The review changed after this request. Submit a new request for the current verdict.");
        return carries ? Nullable!LandingTuple(standing.tuple) : Nullable!LandingTuple.init;
    }

    /// Move a landing on, from the state the host read it in, and tell whoever needs to know.
    void record(long id, LandingState from, LandingState to, string detail, LandingChange change = LandingChange.init)
    {
        import std.string : lineSplitter;

        db.tx({
            auto row = db.get("SELECT * FROM landings WHERE id=?", id);
            string text(string key) => row[key].type == Json.Type.string ? row[key].get!string : null;
            Nullable!string orNull(string s) => s.length ? Nullable!string(s) : Nullable!string.init;
            const candidate = change.candidate.length ? change.candidate : text("candidate_id");
            const publicationBase = change.publicationBase.length ? change.publicationBase : text("base_id");
            const reviewBase = text("review_base_id").length ? text("review_base_id") : text("base_id");
            const requester = StaffId(row["requester_id"].get!long);
            StaffId[] notify = [LandingState.restartPending, LandingState.restartFailed, LandingState.succeeded, LandingState.failed, LandingState.blocked].canFind(to) ? [requester] : null;
            if (change.notifyAssignee)
            {
                auto ticket = db.get("SELECT t.id,t.assignee_id FROM tickets t JOIN items i ON i.owner_type='ticket' AND i.owner_id=t.id WHERE i.id=?", row["review_item_id"].get!long);
                if (ticket.found && ticket["assignee_id"].type == Json.Type.int_ && !notify.canFind(StaffId(ticket["assignee_id"].get!long))) notify ~= StaffId(ticket["assignee_id"].get!long);
                if (ticket.found) detail = "T-" ~ ticket["id"].get!long.to!string ~ ": " ~ detail;
            }
            // Recovery reads base_id as the master the publication was made onto.
            const syncDestination = change.syncDestination.length ? change.syncDestination : text("sync_destination");
            const syncState = to == LandingState.succeeded && syncDestination.length ? "pending" : text("sync_state");
            if (db.run("UPDATE landings SET state=?,detail=?,candidate_id=?,base_id=?,review_base_id=?,sync_destination=?,sync_state=?,updated_at=? WHERE id=? AND state=?", cast(string) to,
                detail, orNull(candidate), publicationBase, reviewBase, orNull(syncDestination), orNull(syncState), now(), id, cast(string) from).changes != 1)
                throw new Exception("Landing " ~ id.to!string ~ " changed while the host was processing it.");
            string first;
            foreach (line; detail.lineSplitter)
            {
                first = line;
                break;
            }
            company.events.emit(Emit(type: "landing." ~ cast(string) to, entity: company.refer(Entity.landing, id), notify: notify, urgent: notify.length > 0,
                summary: "Landing " ~ id.to!string ~ " — " ~ first,
                payload: Json(["commit": row["commit_id"], "base": Json(publicationBase), "tree": row["tree_id"], "reviewBase": Json(reviewBase),
                    "candidate": candidate.length ? Json(candidate) : Json(null), "detail": Json(detail)])));
        });
    }

    /// Record how carrying a landed master out to its destination went.
    void recordSync(long id, bool succeeded, string detail)
    {
        const state = succeeded ? "succeeded" : "blocked";
        auto row = db.get("SELECT * FROM landings WHERE id=?", id);
        if (row["sync_state"] == Json(state) && row["sync_detail"] == Json(detail)) return;
        db.tx({
            if (db.run("UPDATE landings SET sync_state=?,sync_detail=?,updated_at=? WHERE id=? AND state='succeeded' AND sync_state IS ?", state, detail, now(), id,
                row["sync_state"].type == Json.Type.string ? Nullable!string(row["sync_state"].get!string) : Nullable!string.init).changes != 1)
                throw new Exception("Landing " ~ id.to!string ~ " sync state changed while the host was processing it.");
            company.events.emit(Emit(type: "landing.sync_" ~ state, entity: company.refer(Entity.landing, id), notify: [StaffId(row["requester_id"].get!long)], urgent: !succeeded,
                summary: "Landing " ~ id.to!string ~ " — " ~ detail,
                payload: Json(["base": row["base_id"], "candidate": row["candidate_id"], "destination": row["sync_destination"], "detail": Json(detail)])));
        });
    }
}

unittest
{
    import std.exception : collectExceptionMsg;

    import headcount.company : testCompany, testPosition;
    import headcount.company.org : Hire;
    import headcount.company.tickets : CreateTicket, TicketPatch;

    auto company = testCompany();
    scope (exit) company.close();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id;
    const pool = testPosition(company, "reviewer", "Reviewer", PositionId.init, "worker");
    const ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, manager: "manu")).id;
    const rev = company.org.hire(Hire(handle: "rev", kind: StaffKind.agent, position: "reviewer", manager: "manu")).id;
    const ticket = company.tickets.create(CreateTicket(by: manu, title: "Fix it", assignee: "ada"));
    company.db.run("UPDATE tickets SET status='review' WHERE id=?", ticket);
    auto lands = company.landings;
    enum A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", C = "cccccccccccccccccccccccccccccccccccccccc";
    enum D = "dddddddddddddddddddddddddddddddddddddddd", E = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    const tuple = LandingTuple(A, B, C);

    // A review round as a request leaves it: a reviewer's check, the event that asked, and the round's packet.
    const item = ItemId(company.db.insert("INSERT INTO items (owner_type,owner_id,kind,text,state,reviewer_id,created_by,created_at,updated_at) VALUES ('ticket',?,'check','Review','open',?,?,?,?)",
        ticket, rev, manu, now(), now()));
    const asked = company.db.insert("INSERT INTO events (type,entity_type,entity_id,actor_id,summary,payload,created_at) VALUES ('review.requested','ticket',?,?,'',?,?)", ticket, ada,
        `{"reviewer":` ~ rev.value.to!string ~ `,"round":1}`, now());
    assert(collectExceptionMsg(lands.approve(rev, item, 1, LandingTuple(A, A, C))) == "Supply three full SHA-1 object IDs and a commit different from the expected master HEAD.");
    assert(collectExceptionMsg(lands.approve(ada, item, 1, tuple)) == "Only the active assigned reviewer can approve a landing.");
    assert(collectExceptionMsg(lands.approve(rev, item, 2, tuple)) == "This approval must name the current requested review round.");
    assert(collectExceptionMsg(lands.approve(rev, ItemId(99), 1, tuple)) == "This check does not have a current independent review round.");

    // A structured round has to have passed, by this reviewer, on this source, before its reviewer may approve a landing.
    company.db.run("INSERT INTO review_rounds (request_event_id,ticket_id,round,requester_id,reviewer_id,item_id,source_id,packet_json,created_at) VALUES (?,?,1,?,?,?,'src1',?,?)",
        asked, ticket, ada, rev, item, `{"commit":"` ~ A ~ `"}`, now());
    assert(collectExceptionMsg(lands.approve(rev, item, 1, tuple)) == "The current structured PASS, reviewer and exact source must match this explicit landing approval.");
    const done = company.db.insert("INSERT INTO events (type,entity_type,entity_id,actor_id,summary,payload,created_at) VALUES ('review.completed','ticket',?,?,'',?,?)", ticket, rev,
        `{"request_event_id":` ~ asked.to!string ~ `,"source_id":"src1"}`, now());
    company.db.run("UPDATE review_rounds SET result_event_id=?, result_json='{\"verdict\":\"pass\"}' WHERE request_event_id=?", done, asked);
    auto approval = lands.approve(rev, item, 1, tuple);
    assert(approval["round"] == 1 && approval["verdict"] == "PASS land master " ~ A ~ " " ~ B ~ " " ~ C);
    auto stamped = company.db.get("SELECT state,outcome,landing_approval_id FROM items WHERE id=?", item);
    assert(stamped["state"] == "done" && stamped["outcome"] == approval["verdict"] && stamped["landing_approval_id"] == approval["approval"]);

    // Only a manager queues it, by the exact tuple approved; where master follows the forge, nothing is queued here.
    assert(collectExceptionMsg(lands.request(ada, item, tuple)) == "An active manager must request the landing.");
    assert(collectExceptionMsg(lands.request(manu, item, LandingTuple(A, B, D))) == "The assigned reviewer must approve the exact commit and current round with land_review.");
    lands.followsForge = true;
    assert(collectExceptionMsg(lands.request(manu, item, tuple)) == "GitHub master is the integration source. Merge the reviewed PR on GitHub.");
    lands.followsForge = false;
    auto landing = lands.request(manu, item, tuple);
    assert(landing["id"] == 1 && landing["state"] == "queued" && landing["commit_id"] == A && landing["review_base_id"] == B && landing["verdict"] == approval["verdict"]);
    assert(company.db.get("SELECT summary FROM events WHERE type='landing.queued'")["summary"] == "Landing 1 queued for master");
    assert(lands.status(manu, 1)["id"] == 1 && collectExceptionMsg(lands.status(ada, 1)) == "No accessible landing with that ID.");
    assert(lands.verify(1).isNull);

    // The host moves it on from the state it read; its requester hears how it ended.
    lands.record(1, LandingState.queued, LandingState.checking, "Preparing and checking the landing in a disposable checkout.");
    assert(collectExceptionMsg(lands.record(1, LandingState.queued, LandingState.failed, "x")) == "Landing 1 changed while the host was processing it.");
    lands.record(1, LandingState.checking, LandingState.failed, "Tests failed.\nSee the log.", LandingChange(notifyAssignee: true));
    auto failed = company.db.get("SELECT e.summary, (SELECT COUNT(*) FROM notices n WHERE n.event_id=e.id) told FROM events e WHERE e.type='landing.failed'");
    assert(failed["summary"] == "Landing 1 — T-1: Tests failed." && failed["told"] == 2, failed.toString);
    assert(lands.status(manu, 1)["detail"] == "T-1: Tests failed.\nSee the log.");

    // After a rebase without conflict the assignee asserts the new tuple, and the approval is carried to it.
    const rebased = LandingTuple(D, E, C);
    assert(collectExceptionMsg(lands.assertRebase(rev, item, rebased, true)) == "Only the active ticket assignee can assert a rebase.");
    assert(collectExceptionMsg(lands.assertRebase(ada, item, rebased, false)) == "Conflict resolution requires review of the resolution delta.");
    assert(collectExceptionMsg(lands.assertRebase(ada, item, LandingTuple(D, B, C), true)) == "A carried approval requires a new master base and rebased commit.");
    const assertion = lands.assertRebase(ada, item, rebased, true)["assertion"].get!long;
    assert(collectExceptionMsg(lands.request(manu, item, LandingTuple(D, E, D), Nullable!long(assertion))) == "The current assignee must assert this exact conflict-free rebase.");
    auto carried = lands.request(manu, item, rebased, Nullable!long(assertion));
    assert(carried["id"] == 2 && carried["rebase_assertion_id"] == assertion && carried["commit_id"] == D);
    assert(lands.verify(2).get == tuple);

    // A landing that succeeded with somewhere to carry master to waits for that, and its outcome is recorded once.
    lands.record(2, LandingState.queued, LandingState.succeeded, "Serve is listening on published commit " ~ D ~ ".", LandingChange(syncDestination: "origin"));
    assert(lands.status(manu, 2)["sync_state"] == "pending");
    lands.recordSync(2, true, "GitHub master confirmed at " ~ D ~ ".");
    lands.recordSync(2, true, "GitHub master confirmed at " ~ D ~ ".");
    assert(lands.status(manu, 2)["sync_state"] == "succeeded" && company.db.get("SELECT COUNT(*) n FROM events WHERE type='landing.sync_succeeded'")["n"] == 1);

    // When the review moves on, a landing queued on it no longer stands.
    company.db.run("UPDATE items SET outcome='changed' WHERE id=?", item);
    assert(collectExceptionMsg(lands.verify(1)) == "The assigned reviewer must approve the exact commit and current round with land_review.");
}
