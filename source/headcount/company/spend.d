/**
 * Spend: what the turns recorded in the ledger cost, per session, ticket or conversation.
 *
 * A turn belongs to one session and at most one ticket. It may have handled notices from several
 * conversations; each of those gets an even share of it, so a conversation's figures are estimates.
 */
module headcount.company.spend;

import std.math : round;
import std.typecons : Nullable;

import vibe.data.serialization : embedNullable, name, optional;

import headcount.agent : TurnCache, TurnSpend, WakeCause;
import headcount.agent.codex : ApiEstimate, apiEstimate, TurnGroup;
import headcount.company : Company;
import headcount.company.types;
import headcount.db : DB;

/// What was spent on one thing.
struct Spent
{
    long turns;
    Nullable!double cost_usd; /// to a hundredth of a cent; null when no turn reported a cost
    ApiEstimate api_estimate; /// what the Codex turns that reported no cost would have cost at API rates
    Nullable!long tokens_in, tokens_out, cache_read, cache_write;
    long unpriced; /// turns that reported no cost
    long uncounted; /// turns that reported no output tokens
    bool estimate; /// whether the figures are shares of turns rather than whole turns
}

final class Spend
{
    private DB db;

    this(Company company)
    {
        db = company.db;
    }

    /**
     * One row for a finished turn. The session's ticket at this moment is the one charged, and each of the
     * chats whose notices the turn handled gets a share. Returns the row.
     */
    long record(const Session s, TurnSpend spent, const ConversationId[] chats, string startedAt, const WakeCause[] wake, TurnCache cache = TurnCache.init)
    {
        import std.algorithm : canFind, max;
        import std.math : lround;
        import vibe.data.json : Json;

        import headcount.agent : mergeWake;
        import headcount.db : now, parseTime;

        Json[] ids;
        foreach (c; chats)
            if (!ids.canFind(Json(c.value))) ids ~= Json(c.value);
        // How long the session had sat since its last turn, which says how cold its cache was.
        Nullable!long gap;
        auto previous = db.get("SELECT at FROM ledger WHERE session_id=? ORDER BY id DESC LIMIT 1", s.id);
        if (previous.type != Json.Type.undefined)
        {
            const before = parseTime(previous["at"].get!string), started = parseTime(startedAt);
            if (!before.isNull && !started.isNull) gap = max(0L, lround((started.get - before.get).total!"msecs" / 1000.0));
        }
        return db.insert("INSERT INTO ledger (session_id,staff_id,ticket_id,conversation_ids,runtime,model,account_id,cost_usd,tokens_in,tokens_out,cache_read,cache_write,at,"
            ~ "started_at,idle_gap_s,wake,cache_write_5m,cache_write_1h,first_cache_read,first_cache_write,context_tokens,last_call_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            s.id, s.staff_id, s.ticket_id, Json(ids).toString, s.runtime.get("claude"), s.model, s.account_id, spent.cost_usd, spent.tokens_in, spent.tokens_out, spent.cache_read,
            spent.cache_write, now(), startedAt, gap, mergeWake(wake), cache.cache_write_5m, cache.cache_write_1h, cache.first_cache_read, cache.first_cache_write,
            cache.context_tokens, cache.last_call_at);
    }

    /// What a session, a ticket or a conversation has cost so far.
    Spent of(Ref what)
    {
        const shared_ = what.isA(Entity.conversation);
        if (!shared_ && !what.isA(Entity.session) && !what.isA(Entity.ticket)) fail("Spend is kept for sessions, tickets and conversations.");

        const from = shared_ ? "ledger l, json_each(l.conversation_ids) j" : "ledger l";
        const where = shared_ ? "j.value=?" : what.isA(Entity.session) ? "l.session_id=?" : "l.ticket_id=?";
        const weight = shared_ ? "1.0/json_array_length(l.conversation_ids)" : "1.0";

        static struct Totals
        {
            long turns;
            Nullable!double cost_usd, tokens_in, tokens_out, cache_read, cache_write;
            Nullable!long unpriced, uncounted;
        }

        const t = db.one!Totals("SELECT COUNT(*) AS turns, SUM(l.cost_usd*" ~ weight ~ ") AS cost_usd, SUM(l.tokens_in*" ~ weight ~ ") AS tokens_in,
            SUM(l.tokens_out*" ~ weight ~ ") AS tokens_out, SUM(l.cache_read*" ~ weight ~ ") AS cache_read, SUM(l.cache_write*" ~ weight ~ ") AS cache_write,
            SUM(l.cost_usd IS NULL) AS unpriced, SUM(l.tokens_out IS NULL) AS uncounted FROM " ~ from ~ " WHERE " ~ where, what.row).get;

        // Grouped by model, so a session that changed model keeps each model's own rates; and by share, so
        // a conversation is charged the same fraction here as in the reported cost.
        auto groups = db.list!TurnGroup("SELECT l.model AS model, COUNT(*) AS turns, " ~ weight ~ " AS weight, SUM(l.tokens_in) AS tokens_in,
            SUM(l.tokens_out) AS tokens_out, SUM(l.cache_read) AS cache_read, SUM(l.cache_write) AS cache_write FROM " ~ from ~ "
            WHERE " ~ where ~ " AND l.runtime='codex' AND l.cost_usd IS NULL
            GROUP BY l.model, " ~ weight ~ ", l.tokens_in IS NULL, l.tokens_out IS NULL, l.cache_read IS NULL", what.row);

        static Nullable!long whole(Nullable!double v) => v.isNull ? Nullable!long.init : Nullable!long(cast(long) round(v.get));

        Spent s = {turns: t.turns, tokens_in: whole(t.tokens_in), tokens_out: whole(t.tokens_out), cache_read: whole(t.cache_read),
            cache_write: whole(t.cache_write), unpriced: t.unpriced.get(0), uncounted: t.uncounted.get(0), estimate: shared_};
        if (!t.cost_usd.isNull) s.cost_usd = round(t.cost_usd.get * 10_000) / 10_000;
        s.api_estimate = apiEstimate(groups);
        s.api_estimate.scope_ = cast(string) what.kind ~ "-" ~ what.row.to!string;
        return s;
    }
}

private import std.conv : to;

unittest
{
    import headcount.company : testCompany, testPosition;
    import headcount.db : now;

    auto company = testCompany();
    const manu = StaffId(company.db.insert("INSERT INTO staff (handle,name,kind,created_at) VALUES ('manu','Manu','human',?)", now()));
    const session = SessionId(company.db.insert("INSERT INTO sessions (staff_id,status,created_at,updated_at) VALUES (?,'done',?,?)", manu, now(), now()));

    void turn(string runtime, string model, Nullable!double cost, long input, long output, long read, string conversations, Nullable!long ticket = Nullable!long.init)
    {
        import headcount.db : P;

        company.db.run("INSERT INTO ledger (session_id,staff_id,ticket_id,conversation_ids,runtime,model,cost_usd,tokens_in,tokens_out,cache_read,cache_write,at)
            VALUES (?,?,?,?,?,?,?,?,?,?,0,?)", session, manu, ticket.isNull ? P(null) : P(ticket.get), conversations, runtime, model,
            cost.isNull ? P(null) : P(cost.get), input, output, read, now());
    }

    turn("claude", "claude-opus", Nullable!double(0.5), 1000, 200, 4000, "[1,2]", Nullable!long(7));
    turn("codex", "gpt-6-sol", Nullable!double.init, 1_000_000, 100_000, 2_000_000, "[1]", Nullable!long(7));
    turn("codex", "made-up", Nullable!double.init, 10, 10, 10, "[]");

    const whole = company.spend.of(company.refer(session));
    assert(whole.turns == 3 && whole.cost_usd.get == 0.5 && whole.tokens_in.get == 1_001_010 && whole.unpriced == 2 && whole.uncounted == 0 && !whole.estimate);
    // 1M input at $2, 2M cached at $0.20, 100K output at $10
    assert(whole.api_estimate.usd.get == 2 + 0.4 + 1 && whole.api_estimate.turns == 2 && whole.api_estimate.covered_turns == 1
        && whole.api_estimate.unsupported_turns == 1 && whole.api_estimate.scope_ == "session-" ~ session.to!string);

    const ticket = company.spend.of(company.refer(TicketId(7)));
    assert(ticket.turns == 2 && ticket.api_estimate.models.length == 1 && ticket.api_estimate.models[0].rates.get.cached_input == 0.2);

    // Conversation 2 handled half of the first turn; conversation 1 the other half and all of the second.
    const half = company.spend.of(company.refer(ConversationId(2)));
    assert(half.turns == 1 && half.cost_usd.get == 0.25 && half.tokens_in.get == 500 && half.estimate && half.api_estimate.usd.isNull);
    const more = company.spend.of(company.refer(ConversationId(1)));
    assert(more.turns == 2 && more.cost_usd.get == 0.25 && more.tokens_in.get == 1_000_500 && more.api_estimate.usd.get == 3.4);

    const none = company.spend.of(company.refer(ConversationId(9)));
    assert(none.turns == 0 && none.cost_usd.isNull && none.tokens_in.isNull && none.unpriced == 0);
}
