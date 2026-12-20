/// Agent sessions: one run of a staff member, from queued to ended.
module headcount.company.sessions;

import std.conv : to;
import std.typecons : Nullable;

import headcount.db : DB;
import headcount.company : Company, notPorted;
import headcount.company.types;

final class Sessions
{
    private Company company;
    private DB db;

    this(Company company)
    {
        this.company = company;
        db = company.db;
    }

    Session get(SessionId id)
    {
        auto s = db.one!Session("SELECT * FROM sessions WHERE id=?", id);
        return s.isNull ? fail("No such session: S-" ~ id.to!string) : s.get;
    }

    Nullable!Session active(StaffId staffId)
    {
        return db.one!Session("SELECT * FROM sessions WHERE staff_id=? AND status IN ('queued','running','idle') ORDER BY id DESC LIMIT 1", staffId);
    }

    /// An intentional contact brings a retired worker back in a fresh session.
    void revive(Staff s, string reason, TicketId ticketId = TicketId.init, ConversationId[] conversations = null, bool queue = true, string post = null)
    {
        if (s.status != StaffStatus.retired || s.kind != StaffKind.agent || !s.admin_retired_at.isNull) return;
        notPorted("reviving a retired worker");
    }
}
