/**
 * Delivery policy shared by host scheduling and idle-session guards. Notices are retained;
 * lazy ones ride along with the next actionable wake, regardless of how many accumulate.
 */
module headcount.notices;

import std.algorithm : canFind;
import std.array : replace;

import vibe.data.json : Json, serializeToJsonString;

/// Never a reason to wake or steer anyone. The staff deletion types are the purge's audit trail.
immutable LAZY_TYPES = ["staff.paused", "staff.resumed", "rest.noted", "position.context_changed", "staff.deleted",
    "staff.delete_incomplete", "worker.progress"];
/**
 * Event types that are for awareness only: delivered with the next wake-up, never a reason for one.
 * A trivial rebase kept the reviewer's PASS, so review.rebased leaves nothing for them to do.
 */
immutable QUIET_TYPES = ["ticket.landed", "session.recovered", "review.rebased"];

/// SQL over a notice `n` joined to its event `e`. Urgency always wins.
string awarenessNoticeSql(const string[] types = null)
{
    string[] all;
    foreach (t; LAZY_TYPES ~ types)
        if (!all.canFind(t)) all ~= t;
    auto values = serializeToJsonString(all).replace("'", "''");
    enum delivery = "COALESCE(json_extract(e.payload, '$.delivery'), '')";
    return "(n.urgent=0 AND (" ~ delivery ~ "='fyi'
    OR (" ~ delivery ~ "<>'batched' AND e.type IN (SELECT value FROM json_each('" ~ values ~ "')))
    OR EXISTS (SELECT 1 FROM json_each(e.payload, '$.lazyFor') WHERE value=n.staff_id)))";
}

/// Ticket notices and explicitly batched notices have a bounded wake deadline.
string batchedNoticeSql()
{
    return "(n.urgent=0 AND NOT " ~ awarenessNoticeSql(QUIET_TYPES) ~ "
    AND (e.entity_type='ticket' OR COALESCE(json_extract(e.payload, '$.delivery'), '')='batched'))";
}

unittest
{
    assert(awarenessNoticeSql().canFind(`["staff.paused","staff.resumed"`));
    assert(awarenessNoticeSql(["staff.paused", "x'y"]).canFind(`"worker.progress","x''y"]`));
    assert(batchedNoticeSql().canFind(`"review.rebased"]`));
}
