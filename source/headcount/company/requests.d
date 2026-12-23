/**
 * Decisions and assistance asked of one person. A request is a card the reader can act on without the asker's
 * context, with a side-chat for questions; it is answered, revised by its asker, or withdrawn.
 */
module headcount.company.requests;

import std.algorithm : canFind, filter, map;
import std.array : array, join;
import std.conv : to;
import std.digest.sha : LetterCase, sha256Of, toHexString;
import std.regex : ctRegex, replaceAll;
import std.string : indexOf, strip;
import std.typecons : Nullable;
import std.uni : toLower;

import vibe.data.json : deserializeJson, Json, parseJsonString, serializeToJson, serializeToJsonString;
import vibe.data.serialization : storedAs = name;

import headcount.db : DB, found, now, P;
import headcount.company : Company;
import headcount.company.conversations : OpenConversation;
import headcount.company.events : Emit;
import headcount.company.types;

enum RequestKind : string
{
    decision = "decision", /// a choice that belongs to someone else
    assistance = "assistance", /// something only a person can do
}

enum RequestStatus : string
{
    open = "open",
    answered = "answered",
    withdrawn = "withdrawn",
}

/// A request as stored.
struct Request
{
    RequestId id;
    RequestKind kind;
    StaffId asker_id, to_id;
    Nullable!SessionId session_id;
    Nullable!TicketId ticket_id;
    Nullable!ConversationId conversation_id;
    string working_on, why_yours, situation, question;
    string options, refs; /// JSON lists
    RequestStatus status;
    Nullable!string answer;
    string created_at;

    string name() const => "D-" ~ id.to!string;
    bool help() const => kind == RequestKind.assistance;
    string[] choices() const => deserializeJson!(string[])(parseJsonString(options));
    string[] references() const => refs.length ? deserializeJson!(string[])(parseJsonString(refs)) : null;
}

/// A decision to ask of someone. `to` is a handle, "manager", "human" or empty for the nearest manager.
struct AskDecision
{
    StaffId by;
    string to, working_on, why_yours;
    string[] refs;
    string situation, question;
    string[] options;
    TicketId ticket_id;
    SessionId session_id;
}

/// Something only a person can do. `to` is a handle, "manager", "human" or empty for the nearest human.
struct AskAssistance
{
    StaffId by;
    string to, working_on, instructions, summary;
    string[] outcomes, refs;
    TicketId ticket_id;
    SessionId session_id;
}

/// What the asker is told once a request is filed.
struct Asked
{
    string request, asked, side_chat, note;
}

/// An answer: a lettered choice, free text, or both, against the card version that was read.
struct AnswerDecision
{
    StaffId by;
    RequestId id;
    string choice, answer, expected_card;
}

/// A revision of an open request by its asker. A null leaves that part as it is.
struct ReviseDecision
{
    StaffId by;
    RequestId id;
    string expected_card, note;
    Nullable!string working_on, why_yours, context, question;
    Nullable!(string[]) options, refs;
}

/// What the asker is told once a request is revised.
struct Revised
{
    string request, card, note;
}

/// The text of a card that a revision replaced.
struct PreviousCard
{
    string working_on, why_yours, context, question;
    string[] options, refs;
}

/// An earlier version of a request.
struct RequestRevision
{
    string at, by, note;
    PreviousCard previous;
}

/// A request as its card is shown: who asks, what they do, what it is about, and the card itself.
struct RequestView
{
    static struct Reference
    {
        @storedAs("ref") string reference;
        string title;
    }

    string id;
    RequestKind kind;
    string from, from_name, from_role;
    StaffKind from_kind;
    string from_does;
    string[] from_reports_to;
    string why_yours;
    Nullable!string side_chat;
    string to;
    Nullable!string ticket, ticket_title, ticket_label, ticket_now;
    string working_on, context;
    Reference[] refs;
    string question;
    string[] options;
    RequestStatus status;
    Nullable!string answer;
    string asked_at;
    string card; /// quoted when answering or revising; any other value means the reader saw an older version
    Nullable!string revised_at;
    RequestRevision[] revisions;
}

/// Which requests to list; zero IDs mean anyone.
struct RequestFilter
{
    StaffId to, asker;
    bool open_only = true;
}

final class Requests
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    // The decision-bearing text of a card.
    private static struct Content
    {
        string working_on, why_yours, situation, question;
        string[] options, refs;
    }

    Request get(RequestId id)
    {
        auto r = db.one!Request("SELECT * FROM requests WHERE id=?", id);
        return r.isNull ? fail("No such request: D-" ~ id.to!string) : r.get;
    }

    /// The open request whose side-chat a conversation is; null when there is none.
    Nullable!Request openIn(ConversationId conversationId)
    {
        return db.one!Request("SELECT * FROM requests WHERE conversation_id=? AND status='open'", conversationId);
    }

    /**
     * A fingerprint of a card as its reader saw it, so an answer to an older or withdrawn version is refused. It
     * is computed from the stored request, so a card restored to the same content has the same fingerprint. The
     * digest is the one the Node backend computes, so cards quoted before a switch of backend stay valid.
     */
    string cardToken(const Request r)
    {
        const card = Json([r.id.toJson, Json(cast(string) r.kind), r.to_id.toJson, r.ticket_id.isNull ? Json(null) : r.ticket_id.get.toJson,
            Json(r.working_on), Json(r.why_yours), Json(r.situation), Json(r.question), serializeToJson(r.choices), serializeToJson(r.references)]);
        return toHexString!(LetterCase.lower)(sha256Of(jsStringify(card)))[0 .. 16].idup;
    }

    // Inside the caller's transaction: the request is still open and the caller read its current version.
    private void checkCard(const Request r, string expected, string verb)
    {
        if (r.status != RequestStatus.open) fail(r.name ~ " is already " ~ r.status ~ ".");
        if (!expected.strip.length)
            fail("Pass expected_card: the card value of the " ~ r.name ~ " version you read (decision_get " ~ r.name ~ " shows it), so you " ~ verb
                ~ " the request as it stands.");
        if (expected.strip != cardToken(r))
            fail(r.name ~ " has changed since you read it. Read it again with decision_get " ~ r.name ~ " and " ~ verb ~ " the current version.");
    }

    private static string lettered(const string[] options, string separator)
    {
        string[] lines;
        foreach (i, o; options) lines ~= "abcd"[i] ~ ") " ~ o;
        return lines.join(separator);
    }

    // Check and tidy a card's text; the same rules hold when it is asked and when it is revised.
    private Content checked(RequestKind kind, Content c)
    {
        const help = kind == RequestKind.assistance;
        c.working_on = terse(c.working_on, 300, "working_on");
        if (c.working_on.jsLength < 15)
            fail("working_on is too thin. In one or two sentences say what you are working on and for whom: the reader has not seen your session.");
        c.situation = c.situation.replaceAll(ctRegex!`[ \t]+`, " ").replaceAll(ctRegex!`\n{3,}`, "\n\n").strip;
        const what = help ? "Instructions" : "Context";
        if (!c.situation.length) fail(what ~ " cannot be empty");
        if (c.situation.jsLength > 2500)
            fail(what ~ (help ? " are" : " is") ~ " too long (max 2500 chars, got " ~ c.situation.jsLength.to!string
                ~ "). Put the detail on the ticket, in a conversation or in the vault, and list it under refs.");
        c.refs = c.refs.map!(r => company.links.label(company.links.resolve(r))).array;
        if (help)
        {
            c.options = (c.options.length ? c.options : ["I did it"]).map!(o => terse(o, 120, "Outcome")).array;
            if (c.options.length > 4) fail("Give at most four outcomes. They can always answer in their own words instead.");
            c.why_yours = "";
        }
        else
        {
            c.options = c.options.map!(o => terse(o, 300, "Option")).array;
            if (c.options.length < 2 || c.options.length > 4) fail(`Give two to four options. "Something else" is always offered, so do not add it.`);
            c.why_yours = terse(c.why_yours, 300, "why_yours");
        }
        c.question = terse(c.question, LINE, help ? "summary" : "Question");
        return c;
    }

    // Who a request goes to: the named person, or by default the nearest manager for a decision and the nearest human for assistance.
    private Nullable!Staff target(const Staff me, string to, RequestKind kind)
    {
        Nullable!Staff manager()
        {
            auto managers = company.org.managersOf(me);
            return managers.length ? Nullable!Staff(managers[0]) : company.org.nearestHuman(me);
        }

        if (!to.length) return kind == RequestKind.assistance ? company.org.nearestHuman(me) : manager();
        if (to == "human") return company.org.nearestHuman(me);
        if (to == "manager") return manager();
        return Nullable!Staff(company.org.staff(to));
    }

    private Asked ask(RequestKind kind, StaffId by, string to, Content content, TicketId ticketId, SessionId sessionId)
    {
        return db.tx({
            const help = kind == RequestKind.assistance;
            const c = checked(kind, content);
            const me = company.org.staff(by);
            const asked = target(me, to, kind);
            if (asked.isNull || asked.get.id == me.id)
                fail("Nobody to ask: no " ~ (help ? "human" : "manager or human") ~ " found. Name someone with `to` (see staff_list).");
            Nullable!TicketId ticket;
            if (ticketId) ticket = ticketId;
            else if (sessionId) ticket = company.sessions.get(sessionId).ticket_id;
            const id = RequestId(db.insert("INSERT INTO requests (kind,asker_id,to_id,session_id,ticket_id,working_on,why_yours,refs,situation,question,options,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                kind, me.id, asked.get.id, sessionId ? P(sessionId) : P(null), ticket, c.working_on, c.why_yours,
                serializeToJsonString(c.refs), c.situation, c.question, serializeToJsonString(c.options), now()));
            const name = "D-" ~ id.to!string, card = cardToken(get(id));
            // Every request has its own recorded side-chat, opened with the request itself: questions are asked there before choosing.
            const opening = help
                ? "I need your help with something only you can do (" ~ name ~ ").\n\nWorking on: " ~ c.working_on ~ "\n\nWhat I need: " ~ c.question ~ "\n\n"
                    ~ c.situation ~ "\n\nWhen done, answer with decision_answer " ~ name ~ " (expected_card " ~ card ~ "): " ~ lettered(c.options, "  ")
                    ~ ", or write why you could not. Ask me anything here first."
                : "I need a decision from you (" ~ name ~ ").\n\nWorking on: " ~ c.working_on ~ "\nWhy it is yours: " ~ c.why_yours ~ "\n\n" ~ c.situation
                    ~ "\n\nQuestion: " ~ c.question ~ "\n" ~ lettered(c.options, "\n") ~ "\n\nAsk me anything here first. To decide, use decision_answer with "
                    ~ name ~ " and expected_card " ~ card ~ ".";
            const chat = company.conversations.start(OpenConversation(by: me.id, kind: ConversationKind.decision,
                title: (help ? "Assistance " : "Decision ") ~ name ~ ": " ~ excerpt(c.question, 110), members: [asked.get.handle],
                tags: [cast(string) kind], urgent: true, about: ticket.isNull ? null : ["T-" ~ ticket.get.to!string], message: opening));
            db.run("UPDATE requests SET conversation_id=? WHERE id=?", chat, id);
            const about = name ~ (ticket.isNull ? "" : ", T-" ~ ticket.get.to!string), conv = "C-" ~ chat.to!string;
            // The person asked is told of a decision through the side-chat's opening message, and of assistance directly.
            if (help)
                company.events.emit(Emit(type: "assistance.requested", entity: company.refer(id), actor: me.id, urgent: true, notify: [asked.get.id],
                    summary: "@" ~ me.handle ~ " needs your help (" ~ about ~ "): " ~ c.question ~ ". " ~ excerpt(c.situation, 400) ~ " Outcomes: "
                        ~ lettered(c.options, "  ") ~ ". Answer with decision_answer, expected_card " ~ card ~ "."));
            else
                company.events.emit(Emit(type: "decision.requested", entity: company.refer(id), actor: me.id, urgent: true,
                    summary: "@" ~ me.handle ~ " needs a decision (" ~ about ~ "). Working on: " ~ c.working_on ~ " Context: " ~ excerpt(c.situation, 400)
                        ~ " Question: " ~ c.question ~ " Options: " ~ lettered(c.options, "  ") ~ ". Answer with decision_answer, expected_card " ~ card ~ "."));
            return Asked(name, "@" ~ asked.get.handle, conv, help
                ? "They may ask you questions in " ~ conv ~ ": answer them there, briefly. Their answer arrives as a notice. Carry on with anything that does not depend on it, otherwise record a rest_note (needs-human, on "
                    ~ name ~ ") and end your turn."
                : "The decider may ask you questions in " ~ conv
                    ~ " before choosing: answer them there, briefly. The decision itself arrives as a notice. Carry on with anything that does not depend on it, otherwise end your turn and wait.");
        });
    }

    /**
     * Ask one person for a decision. The reader has none of the asker's context, so the card reads top-down: what
     * the asker is working on, why the choice is the reader's, the context, the one question, and two to four
     * options. The answer comes back as a notice.
     */
    Asked askDecision(AskDecision p)
    {
        return ask(RequestKind.decision, p.by, p.to, Content(p.working_on, p.why_yours, p.situation, p.question, p.options, p.refs), p.ticket_id, p.session_id);
    }

    /// Ask a person to do something only they can: what to do, and up to four outcomes to answer with ("I did it" when none are given).
    Asked askAssistance(AskAssistance p)
    {
        return ask(RequestKind.assistance, p.by, p.to, Content(p.working_on, "", p.instructions, p.summary, p.outcomes, p.refs), p.ticket_id, p.session_id);
    }

    /// Answer an open request: the person asked, or a manager. The side-chat is concluded, the asker told and the ticket noted.
    string answer(AnswerDecision p)
    {
        return db.tx({
            const r = get(p.id), me = company.org.staff(p.by), help = r.help;
            if (r.status != RequestStatus.open) fail(r.name ~ " is already " ~ r.status ~ ".");
            if (r.to_id != me.id && !company.org.canManage(me)) fail(r.name ~ " was asked of @" ~ company.org.staff(r.to_id).handle ~ ", not you.");
            checkCard(r, p.expected_card, "answer");
            const options = r.choices, letter = p.choice.strip.toLower;
            const i = letter.length ? "abcd".indexOf(letter[0]) : -1;
            if (p.choice.length && (i < 0 || i >= options.length)) fail(`No option "` ~ p.choice ~ `". Options: ` ~ lettered(options, "  "));
            const text = [i >= 0 ? "abcd"[i] ~ ") " ~ options[i] : "", p.answer.strip].filter!(x => x.length).join(". ");
            if (!text.length) fail(help ? "Pick an outcome, write what happened (e.g. why you could not), or both." : "Pick an option, write an answer, or both.");
            db.run("UPDATE requests SET status='answered', answer=?, answered_by=?, answered_at=? WHERE id=?", terse(text, 600, "Answer"), me.id, now(), r.id);
            if (!r.conversation_id.isNull) company.conversations.conclude(r.conversation_id.get, me.id, excerpt((help ? "Answered: " : "Decided: ") ~ text, 300));
            company.events.emit(Emit(type: r.kind ~ ".answered", entity: company.refer(r.id), actor: me.id, urgent: true,
                notify: [r.asker_id], payload: Json(["card": Json(p.expected_card.strip)]),
                summary: "@" ~ me.handle ~ (help ? " answered your assistance request " : " decided ") ~ r.name ~ ` ("` ~ excerpt(r.question, 80) ~ `"): ` ~ text));
            if (!r.ticket_id.isNull) company.tickets.note(r.ticket_id.get, me.id, excerpt((help ? "Assistance " : "Decided ") ~ r.name ~ ": " ~ text, 230));
            return r.name ~ " answered";
        });
    }

    /// The asker takes an open request back. The person asked hears at once, so nobody spends time on a question that is gone.
    string withdraw(StaffId by, RequestId id)
    {
        return db.tx({
            const r = get(id);
            if (r.asker_id != by) fail("Only the person who asked can withdraw a request.");
            if (r.status != RequestStatus.open) return r.name ~ " is already " ~ r.status;
            db.run("UPDATE requests SET status='withdrawn', answered_at=? WHERE id=? AND status='open'", now(), id);
            company.events.emit(Emit(type: r.kind ~ ".withdrawn", entity: company.refer(id), actor: by, notify: [r.to_id],
                summary: "@" ~ company.org.staff(by).handle ~ " withdrew " ~ r.name ~ ` ("` ~ excerpt(r.question, 80) ~ `"): it no longer needs an answer.`));
            return r.name ~ " withdrawn";
        });
    }

    /**
     * Withdraw every open request a retiring worker asked, since nobody is left to act on the answers. Each
     * side-chat is concluded and the person asked is told, in place of any notice of the request they have not
     * yet been given. `by` is whoever retired the worker. Returns the request references.
     */
    string[] withdrawAllOf(const Staff asker, StaffId by)
    {
        const reason = "Withdrawn automatically when @" ~ asker.handle ~ " retired.";
        string[] withdrawn;
        foreach (r; db.list!Request("SELECT * FROM requests WHERE status='open' AND asker_id=? ORDER BY id", asker.id))
        {
            db.run("UPDATE requests SET status='withdrawn', answered_at=? WHERE id=? AND status='open'", now(), r.id);
            if (!r.conversation_id.isNull) company.conversations.conclude(r.conversation_id.get, by, reason);
            const at = now();
            db.run(`UPDATE notices SET delivered_at=?, read_at=COALESCE(read_at,?), broadcast_pending=0 WHERE staff_id=? AND delivered_at IS NULL
                AND claimed_session IS NULL AND event_id IN (SELECT id FROM events WHERE entity_type='request' AND entity_id=?)`, at, at, r.to_id, r.id);
            company.events.emit(Emit(type: r.kind ~ ".withdrawn", entity: company.refer(r.id), actor: by, notify: [r.to_id],
                summary: r.name ~ ` ("` ~ excerpt(r.question, 80) ~ `") no longer needs an answer. ` ~ reason));
            withdrawn ~= r.name;
        }
        return withdrawn;
    }

    // What a revision event records.
    private static struct RevisionRecord
    {
        string note;
        PreviousCard previous;
        string card_before, card;
    }

    /**
     * The asker changes an open request in place, usually after a question in its side-chat. The version they read
     * must still be the current one, so two edits cannot overwrite each other unseen. The replaced version is kept
     * in the revision event and in a side-chat note; the person asked is told, and an answer to the older card is refused.
     */
    Revised revise(ReviseDecision p)
    {
        return db.tx({
            const r = get(p.id), me = company.org.staff(p.by), help = r.help;
            if (r.asker_id != me.id) fail("Only the person who asked can revise " ~ r.name ~ ".");
            checkCard(r, p.expected_card, "revise");
            const note = terse(p.note, 300, "note");
            if (help && !p.why_yours.isNull) fail("An assistance request has no why_yours.");
            const before = cardToken(r);
            auto old = Content(r.working_on, r.why_yours, r.situation, r.question, r.choices, r.references);
            const next = checked(r.kind, Content(p.working_on.get(old.working_on), p.why_yours.get(old.why_yours), p.context.get(old.situation),
                p.question.get(old.question), p.options.get(old.options), p.refs.get(old.refs)));
            db.run("UPDATE requests SET working_on=?, why_yours=?, refs=?, situation=?, question=?, options=? WHERE id=?", next.working_on, next.why_yours,
                serializeToJsonString(next.refs), next.situation, next.question, serializeToJsonString(next.options), r.id);
            const card = cardToken(get(r.id));
            if (card == before) fail("Nothing changed in " ~ r.name ~ ". Give the new context, question, options or refs, or reply in the side-chat that it stands.");

            string lines(string question, const string[] options)
            {
                return ([(help ? "What I need: " : "Question: ") ~ question] ~ lettered(options, "\n")).filter!(x => x.length).join("\n");
            }

            string[] changed;
            if (old.working_on != next.working_on) changed ~= "working on";
            if (old.why_yours != next.why_yours) changed ~= "why it is yours";
            if (old.situation != next.situation) changed ~= help ? "instructions" : "context";
            if (old.refs != next.refs) changed ~= "refs";
            if (!r.conversation_id.isNull)
                company.conversations.post(r.conversation_id.get, me.id, [
                    "I revised " ~ r.name ~ ": " ~ note, "Now:\n" ~ lines(next.question, next.options),
                    "Previous version:\n" ~ lines(old.question, old.options) ~ (changed.length ? "\nAlso changed: " ~ changed.join(", ") ~ "." : "")
                        ~ (old.situation != next.situation ? "\nPrevious " ~ (help ? "instructions" : "context") ~ ": " ~ old.situation : ""),
                    "Answers to the previous version are refused. To " ~ (help ? "answer" : "decide") ~ ", use decision_answer with " ~ r.name
                        ~ " and expected_card " ~ card ~ ".",
                ].join("\n\n"), true, null, Nullable!StaffId(r.to_id));
            company.events.emit(Emit(type: r.kind ~ ".revised", entity: company.refer(r.id), actor: me.id, urgent: true, notify: [r.to_id],
                payload: serializeToJson(RevisionRecord(note, PreviousCard(old.working_on, old.why_yours, old.situation, old.question, old.options, old.refs), before, card)),
                summary: r.name ~ " revised by @" ~ me.handle ~ ": " ~ note ~ ". " ~ (help ? "What I need: " : "Question: ") ~ next.question ~ " "
                    ~ (help ? "Outcomes: " : "Options: ") ~ lettered(next.options, "  ") ~ ". The previous version is in "
                    ~ (r.conversation_id.isNull ? "decision_get" : "C-" ~ r.conversation_id.get.to!string)
                    ~ "; answer the current one with decision_answer, expected_card " ~ card ~ "."));
            return Revised(r.name, card, "@" ~ company.org.staff(r.to_id).handle ~ " was told. Answers to the previous version are refused.");
        });
    }

    // ── reading ──

    /// One request as its asker, the person asked or a manager sees it.
    RequestView show(StaffId by, RequestId id)
    {
        const r = get(id), me = company.org.staff(by);
        if (r.asker_id != me.id && r.to_id != me.id && !company.org.canManage(me))
            fail(r.name ~ " is between @" ~ company.org.staff(r.asker_id).handle ~ " and @" ~ company.org.staff(r.to_id).handle ~ ".");
        return view(r, revisions([id]).get(id, null));
    }

    /// The latest requests asked of or by someone, newest first. Only the open ones carry their earlier versions.
    RequestView[] list(RequestFilter f = RequestFilter.init)
    {
        const to = f.to ? Nullable!StaffId(f.to) : Nullable!StaffId.init, asker = f.asker ? Nullable!StaffId(f.asker) : Nullable!StaffId.init;
        auto rows = db.list!Request("SELECT * FROM requests WHERE (? IS NULL OR to_id=?) AND (? IS NULL OR asker_id=?) AND (?=0 OR status='open') ORDER BY id DESC LIMIT 50",
            to, to, asker, asker, f.open_only);
        auto earlier = revisions(rows.filter!(r => r.status == RequestStatus.open).map!(r => r.id).array);
        return rows.map!(r => view(r, earlier.get(r.id, null))).array;
    }

    // Earlier versions of requests, from their revision events, oldest first.
    private RequestRevision[][RequestId] revisions(const RequestId[] ids)
    {
        RequestRevision[][RequestId] result;
        if (!ids.length) return result;
        foreach (e; db.all("SELECT entity_id, actor_id, payload, created_at FROM events WHERE entity_type='request' AND type IN ('decision.revised','assistance.revised') AND entity_id IN ("
            ~ ids.map!(_ => "?").join(",") ~ ") ORDER BY id", ids.map!(id => P(id)).array))
        {
            auto record = deserializeJson!RevisionRecord(parseJsonString(e["payload"].get!string));
            result[RequestId(e["entity_id"].get!long)] ~= RequestRevision(e["created_at"].get!string,
                e["actor_id"].type == Json.Type.int_ ? "@" ~ company.org.staff(StaffId(e["actor_id"].get!long)).handle : "", record.note, record.previous);
        }
        return result;
    }

    // The title of something a card refers to; empty for things without one.
    private string titleOf(Ref r)
    {
        string table, column = "title";
        switch (r.kind)
        {
        case Entity.ticket: table = "tickets"; break;
        case Entity.conversation: table = "conversations"; break;
        case Entity.article: table = "kb_articles"; break;
        case Entity.vault: table = "vault"; break;
        case Entity.project: table = "projects"; column = "name"; break;
        default: return "";
        }
        auto row = db.get("SELECT " ~ column ~ " AS title FROM " ~ table ~ " WHERE id=?", r.row);
        return row.found && row["title"].type == Json.Type.string ? row["title"].get!string : "";
    }

    private RequestView view(const Request r, RequestRevision[] revisions)
    {
        const asker = company.org.staff(r.asker_id);
        const seats = company.org.seatsOf(asker.id);
        RequestView v;
        v.id = r.name;
        v.kind = r.kind;
        v.from = "@" ~ asker.handle;
        v.from_name = asker.name;
        v.from_role = seats.map!(p => p.title).join(", ");
        v.from_kind = asker.kind;
        v.from_does = seats.map!(p => p.description).filter!(d => d.length).join(" ");
        v.from_reports_to = company.org.managersOf(asker).map!(m => "@" ~ m.handle).array;
        v.why_yours = r.why_yours;
        if (!r.conversation_id.isNull) v.side_chat = "C-" ~ r.conversation_id.get.to!string;
        v.to = "@" ~ company.org.staff(r.to_id).handle;
        if (!r.ticket_id.isNull)
        {
            const t = company.tickets.get(r.ticket_id.get);
            v.ticket = "T-" ~ t.id.to!string;
            v.ticket_title = t.title;
            v.ticket_label = shortLabel(t.title, t.label);
            v.ticket_now = t.now;
        }
        v.working_on = r.working_on;
        v.context = r.situation;
        v.refs = r.references.map!(reference => RequestView.Reference(reference, titleOf(company.links.resolve(reference)))).array;
        v.question = r.question;
        v.options = r.choices;
        v.status = r.status;
        v.answer = r.answer;
        v.asked_at = r.created_at;
        v.card = cardToken(r);
        if (revisions.length) v.revised_at = revisions[$ - 1].at;
        v.revisions = revisions;
        return v;
    }
}

unittest
{
    import std.algorithm : canFind, map;
    import std.array : array;
    import std.exception : collectExceptionMsg;
    import std.string : startsWith;
    import std.typecons : Nullable;

    import headcount.db : now;
    import headcount.company : Company, testCompany, testPosition;
    import headcount.company.org : Hire;
    import headcount.company.tickets : CreateTicket;

    auto company = testCompany();
    scope (exit) company.db.close();
    auto director = company.testPosition("director", "Director", PositionId.init, "standing", true);
    company.testPosition("coder", "Coder", director, "worker");
    auto manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human, position: "director")).id;
    auto ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder")).id;
    auto bob = company.org.hire(Hire(handle: "bob", kind: StaffKind.agent, position: "coder")).id;

    StaffId[] told(string type)
    {
        return company.db.all("SELECT staff_id FROM notices WHERE event_id=(SELECT MAX(id) FROM events WHERE type=?) ORDER BY id", type)
            .map!(r => StaffId(r["staff_id"].get!long)).array;
    }

    // The fingerprint is the digest the Node backend computes for the same row:
    // sha256 of [1,"decision",1,null,"","","s","q?",["a","b"],[]], first 16 hex characters.
    auto raw = company.db.insert(`INSERT INTO requests (asker_id,to_id,situation,question,options,created_at) VALUES (?,?,'s','q?','["a","b"]',?)`, bob, manu, now());
    assert(company.requests.cardToken(company.requests.get(RequestId(raw))) == "d055fa436b551e7a");
    assert(collectExceptionMsg(company.requests.get(RequestId(99))) == "No such request: D-99");

    // A decision goes to the asker's manager by default, with a side-chat whose first message is the card.
    auto ticket = company.tickets.create(CreateTicket(by: manu, title: "Port the store", assignee: "ada"));
    auto ask = AskDecision(by: ada, working_on: "Porting the SQLite store to D for Manu", why_yours: "You own the repository layout",
        situation: "The amalgamation  is 9 MB.\n\n\n\nVendoring bloats the repo.", question: "Vendor SQLite or fetch it at build time?",
        options: ["Vendor it", "Fetch and cache"], refs: ["T-1"], ticket_id: ticket);
    auto asked = company.requests.askDecision(ask);
    assert(asked.request == "D-2" && asked.asked == "@manu" && asked.side_chat == "C-1");
    auto r = company.requests.get(RequestId(2));
    assert(r.situation == "The amalgamation is 9 MB.\n\nVendoring bloats the repo." && r.references == ["T-1"] && r.conversation_id.get == ConversationId(1));
    auto card = company.requests.cardToken(r);
    auto opening = company.db.get("SELECT body FROM messages WHERE conversation_id=1")["body"].get!string;
    assert(opening.startsWith("I need a decision from you (D-2).\n\nWorking on: Porting the SQLite store to D for Manu\nWhy it is yours: You own the repository layout\n\n"));
    assert(opening.canFind("\n\nQuestion: Vendor SQLite or fetch it at build time?\na) Vendor it\nb) Fetch and cache\n\nAsk me anything here first. To decide, use decision_answer with D-2 and expected_card " ~ card ~ "."));
    assert(company.conversations.get(ConversationId(1)).kind == ConversationKind.decision && company.tags.of(company.refer(ConversationId(1))) == ["decision"] && told("message.posted") == [manu]);
    ask.working_on = "too thin";
    assert(collectExceptionMsg(company.requests.askDecision(ask)).startsWith("working_on is too thin."));
    ask.working_on = "Porting the SQLite store to D for Manu";
    ask.options = ["only one"];
    assert(collectExceptionMsg(company.requests.askDecision(ask)).startsWith("Give two to four options."));
    assert(collectExceptionMsg(company.requests.askDecision(AskDecision(by: manu, working_on: "Deciding something for myself", why_yours: "x", situation: "s", question: "q", options: ["a", "b"])))
        .startsWith("Nobody to ask: no manager or human found."));

    // The view carries who asks and the card's fingerprint; outsiders cannot read it.
    auto view = company.requests.show(manu, RequestId(2));
    assert(view.from == "@ada" && view.from_role == "Coder" && view.to == "@manu" && view.ticket.get == "T-1" && view.ticket_title.get == "Port the store");
    assert(view.card == card && view.refs[0].title == "Port the store" && view.options.length == 2 && view.revised_at.isNull);
    assert(collectExceptionMsg(company.requests.show(bob, RequestId(2))) == "D-2 is between @ada and @manu.");

    // A question in the side-chat reaches the asker with what to do next; a revision changes the card and refuses the old one.
    company.conversations.post(ConversationId(1), manu, "what about CI time?");
    assert(told("decision.discussed") == [ada]);
    assert(collectExceptionMsg(company.requests.revise(ReviseDecision(by: ada, id: RequestId(2), note: "x"))).startsWith("Pass expected_card: the card value of the D-2 version you read"));
    assert(collectExceptionMsg(company.requests.revise(ReviseDecision(by: ada, id: RequestId(2), expected_card: card, note: "nothing"))).startsWith("Nothing changed in D-2."));
    auto revised = company.requests.revise(ReviseDecision(by: ada, id: RequestId(2), expected_card: card, note: "added the CI option",
        options: Nullable!(string[])(["Vendor it", "Fetch and cache", "System package on CI"])));
    auto newCard = revised.card;
    assert(newCard != card && told("decision.revised") == [manu]);
    auto note = company.db.get("SELECT body FROM messages WHERE conversation_id=1 ORDER BY id DESC LIMIT 1")["body"].get!string;
    assert(note.startsWith("I revised D-2: added the CI option\n\nNow:\nQuestion: Vendor SQLite or fetch it at build time?\na) Vendor it\nb) Fetch and cache\nc) System package on CI\n\nPrevious version:\n"));
    auto after = company.requests.show(ada, RequestId(2));
    assert(after.revisions.length == 1 && after.revisions[0].by == "@ada" && after.revisions[0].previous.options.length == 2 && after.revised_at.get == after.revisions[0].at);
    assert(collectExceptionMsg(company.requests.answer(AnswerDecision(by: manu, id: RequestId(2), choice: "b", expected_card: card)))
        == "D-2 has changed since you read it. Read it again with decision_get D-2 and answer the current version.");

    // Answering records the choice, concludes the side-chat, tells the asker and notes the ticket.
    assert(collectExceptionMsg(company.requests.answer(AnswerDecision(by: bob, id: RequestId(2), choice: "b", expected_card: newCard))) == "D-2 was asked of @manu, not you.");
    assert(collectExceptionMsg(company.requests.answer(AnswerDecision(by: manu, id: RequestId(2), choice: "d", expected_card: newCard))).startsWith(`No option "d". Options: a) Vendor it`));
    assert(collectExceptionMsg(company.requests.answer(AnswerDecision(by: manu, id: RequestId(2), expected_card: newCard))) == "Pick an option, write an answer, or both.");
    assert(company.requests.answer(AnswerDecision(by: manu, id: RequestId(2), choice: " B ", answer: " cache it in CI ", expected_card: newCard)) == "D-2 answered");
    assert(company.requests.get(RequestId(2)).answer.get == "b) Fetch and cache. cache it in CI" && company.conversations.get(ConversationId(1)).status == ConversationStatus.concluded);
    assert(told("decision.answered") == [ada]);
    assert(company.db.get("SELECT summary FROM events WHERE type='decision.answered'")["summary"]
        == `@manu decided D-2 ("Vendor SQLite or fetch it at build time?"): b) Fetch and cache. cache it in CI`);
    assert(company.db.get("SELECT body FROM ticket_log WHERE ticket_id=1 ORDER BY id DESC LIMIT 1")["body"] == "Decided D-2: b) Fetch and cache. cache it in CI");
    assert(collectExceptionMsg(company.requests.answer(AnswerDecision(by: manu, id: RequestId(2), choice: "a", expected_card: newCard))) == "D-2 is already answered.");

    // Assistance goes to the nearest human, defaults to one outcome, and may be withdrawn by its asker only.
    auto help = company.requests.askAssistance(AskAssistance(by: bob, working_on: "Testing the Windows build for the port", instructions: "Install MSVC build tools.",
        summary: "Install the compiler"));
    assert(help.request == "D-3" && help.asked == "@manu" && told("assistance.requested") == [manu]);
    assert(company.requests.get(RequestId(3)).kind == RequestKind.assistance && company.requests.get(RequestId(3)).choices == ["I did it"] && company.tags.of(company.refer(ConversationId(2))) == ["assistance"]);
    assert(company.requests.list(RequestFilter(to: manu)).length == 2 && company.requests.list(RequestFilter(asker: bob))[0].id == "D-3");
    assert(company.requests.list(RequestFilter(open_only: false)).length == 3);
    assert(collectExceptionMsg(company.requests.withdraw(ada, RequestId(3))) == "Only the person who asked can withdraw a request.");
    assert(company.requests.withdraw(bob, RequestId(3)) == "D-3 withdrawn" && company.requests.withdraw(bob, RequestId(3)) == "D-3 is already withdrawn" && told("assistance.withdrawn") == [manu]);

    // A retiring worker's open requests are withdrawn for them.
    assert(company.requests.withdrawAllOf(company.org.staff(bob), manu) == ["D-1"]);
    assert(company.requests.get(RequestId(1)).status == RequestStatus.withdrawn && company.requests.list(RequestFilter()).length == 0);
}
