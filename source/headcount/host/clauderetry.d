/**
 * One real queued turn may test an operator's report of a Claude reset. The holds stay in
 * every company until the turn succeeds. Only the spent receipt survives a server restart.
 * All calls run on the server thread, without yielding to another request or dispatch.
 */
module headcount.host.clauderetry;

import core.time : minutes, seconds;
import std.algorithm : canFind, startsWith;
import std.conv : to;
import std.datetime : Clock, SysTime, UTC;
import std.typecons : Nullable;
import std.uuid : randomUUID;
import vibe.data.json : Json, serializeToJson, serializeToJsonString;

import headcount.agent : Account, AccountKind, QuotaHold, UsageReading, UsageWindow;
import headcount.company : Company;
import headcount.company.events : Emit;
import headcount.company.sessions : providerStop, switchState;
import headcount.company.types;
import headcount.db : found, parseTime;
import headcount.host.signins : signInOf;

private void require(bool ok, string why)
{
    if (!ok) throw new HeadcountError(why);
}

// A reset need not move the provider's deadline. Neither the model of a waiting
// session nor an earlier full window identifies what the provider refused.
private string[] capacity(const UsageReading r, SysTime at)
{
    require(r.ok && !r.checked.isNull && r.checked.get <= at && at - r.checked.get < 5.minutes && r.failed_probe.isNull,
        "Refresh Claude usage first. A fresh successful reading is required in every company.");
    require(r.retry_capacity && r.identity.get("").length != 0 && !r.unavailable.length,
        "Cannot verify the Claude sign-in, complete plan limits and disabled extra usage. Leave the holds in place.");
    string[] seen;
    bool fable;
    void check(const UsageWindow w)
    {
        const key = w.key.get("");
        require(!w.utilization.isNull, "Refresh Claude usage first. The stored reading lacks enforcement percentages.");
        require(key.length != 0 && key != "claude:extra_usage" && !seen.canFind(key) && w.utilization.get >= 0 && w.utilization.get < 100
            && parseTime(w.resets_at.get("")).get(SysTime.min) > at, "A limit is missing, exhausted, duplicated or out of date.");
        seen ~= key;
        if (key == "claude:model:Fable" || key == "claude:model:fable" || key.startsWith("claude:model:claude-fable-")) fable = true;
    }
    foreach (w; r.windows) check(w);
    if (!r.seven_day_oauth_apps.isNull) check(r.seven_day_oauth_apps.get);
    require(fable && seen.canFind("claude:seven_day"), "Claude must report weekly and Fable limits before a retry.");
    require(r.five_hour_absent != seen.canFind("claude:five_hour"),
        "Refresh Claude usage first. Cannot tell whether the five-hour limit was reported.");
    return seen;
}

final class ClaudeRetry
{
    struct Member
    {
        string id;
        Company company;
    }
    Member[] delegate() members;
    private const string[string] env;
    private struct Affected
    {
        Member member;
        AccountId account;
        string[] windows;
    }
    private struct Attempt
    {
        long admin;
        Company company;
        SessionId session;
        AccountId account;
        string model, key, identity, revision;
        Affected[] affected;
        string[] readings; // bound to the preview only, never written to the audit
        QuotaHold[] holds;
    }
    private Attempt preview, active;
    private string confirmation, attempt;
    private SysTime expires;
    private bool running;

    this()
    {
        import std.process : environment;
        env = cast(const) environment.toAA;
    }

    private Attempt inspect(long admin, Company c, SessionId id, SysTime at, bool queued)
    {
        const s = c.sessions.get(id);
        require(s.runtime.get("") == "claude" && !s.account_id.isNull && s.model.get("").length != 0
            && !s.end_requested && !s.pause_now && providerStop(s).isNull && c.sessions.hold().isNull
            && c.org.staff(s.staff_id).status == StaffStatus.active && (!queued || s.status == SessionStatus.queued)
            && switchState(s)["pending"].type == Json.Type.undefined, "Choose an active agent's queued Claude session without a pause, stop or pending switch.");
        const a = c.accounts.get(s.account_id.get);
        require(a.provider == "claude" && a.kind != AccountKind.apiKey && !a.disabled, "An enabled Claude subscription is required.");
        Attempt p = {admin: admin, company: c, session: id, account: a.id, model: s.model.get, key: signInOf(a, env), revision: s.updated_at};
        p.holds = c.accounts.holds(a, at);
        require(p.holds.length != 0, "No active holds on this account.");
        foreach (h; p.holds)
            require(h.reason == "weekly limit" && !h.quota.isNull && h.quota.get.unclassified && !h.quota.get.keys.length
                && h.quota.get.since > 0 && !h.quota.get.provisional && parseTime(h.until).get(SysTime.min) > at,
                "Only legacy unidentified weekly holds can be retried. Another refusal or limit is still in force.");
        bool included;
        foreach (m; members())
            foreach (other; m.company.accounts.all)
            {
                if (other.provider != "claude" || signInOf(other, env) != p.key) continue;
                require(!other.disabled && m.company.accounts.holds(other, at) == p.holds,
                    "The companies do not have the same active holds. Wait for sharing and check again.");
                auto reading = other.usage.get(UsageReading.init);
                auto windows = capacity(reading, at);
                p.readings ~= reading.checked_at ~ serializeToJsonString(reading.windows)
                    ~ (reading.seven_day_oauth_apps.isNull ? "" : serializeToJsonString(reading.seven_day_oauth_apps.get));
                if (!p.identity.length) p.identity = reading.identity.get;
                require(p.identity == reading.identity.get, "The companies disagree about the signed-in identity.");
                foreach (h; p.holds)
                {
                    const ms = reading.checked.get.toUnixTime!long * 1000 + reading.checked.get.fracSecs.total!"msecs";
                    require(ms > h.quota.get.since, "The reading must be newer than every refusal.");
                    if (queued && active.company is null)
                        require(!m.company.db.get("SELECT 1 FROM events WHERE type='account.retry_spent' AND entity_type='account' AND entity_id=? AND json_extract(payload,'$.since')=? LIMIT 1",
                            other.id, h.quota.get.since).found, "A retry has already been spent. Wait for expiry or use an independent account.");
                }
                if (m.company is c && other.id == a.id) included = true;
                p.affected ~= Affected(m, other.id, windows);
            }
        require(included, "The selected company is no longer served.");
        return p;
    }

    /// Called only after interactive Serve administrator authentication.
    Json request(long admin, string companyId, long session, string confirm)
    {
        const at = Clock.currTime(UTC());
        if (!running && at >= expires) active = Attempt.init;
        require(active.company is null, "A retry is already reserved or running.");
        Company c;
        foreach (m; members()) if (m.id == companyId) c = m.company;
        require(c !is null, "Unknown company.");
        auto p = inspect(admin, c, SessionId(session), at, true);
        if (!confirm.length)
        {
            preview = p;
            confirmation = randomUUID().toString;
            expires = at + 2.minutes;
            Json[] accounts, holds;
            foreach (a; p.affected)
                accounts ~= Json(["company": Json(a.member.id), "account_id": Json(a.account.value),
                    "reported_windows": serializeToJson(a.windows), "five_hour_reported": Json(a.windows.canFind("claude:five_hour"))]);
            foreach (h; p.holds) holds ~= Json(["since_ms": Json(h.quota.get.since), "until": Json(h.until)]);
            return Json(["identity": Json(p.identity), "accounts": Json(accounts), "holds": Json(holds), "session": Json(session),
                "company": Json(companyId), "model": Json(p.model), "confirm": Json(confirmation),
                "warning": Json("The original cause is unknown. Confirm only after a plan reset with no credit restriction. One queued turn will run. Success releases these holds in every listed company.")]);
        }
        require(at < expires && confirmation == confirm && p == preview, "Preview expired or changed. Check the affected accounts and holds again.");
        confirmation = null;
        preview = Attempt.init;
        attempt = randomUUID().toString;
        // All receipts commit before the exception to dispatch is visible. A partial
        // write costs the opportunity to retry but cannot authorise even one turn.
        foreach (a; p.affected)
            foreach (h; p.holds)
                a.member.company.events.emit(Emit(type: "account.retry_spent", entity: a.member.company.refer(a.account), explicitOnly: true,
                    summary: "Serve administrator authorised one Claude turn after a reset.",
                    payload: Json(["attempt": Json(attempt), "since": Json(h.quota.get.since), "until": Json(h.until), "admin": Json(admin)])));
        active = p;
        expires = at + 2.minutes;
        return Json(["reserved": Json(true)]);
    }

    private bool matches(Company c, SessionId id) => active.company is c && active.session == id;

    // Recheck every copy as dispatch considers the turn, again after the claim,
    // and at successful settlement. A change or a missing reading keeps all holds.
    private bool unchanged(bool queued)
    {
        try
        {
            auto p = inspect(active.admin, active.company, active.session, Clock.currTime(UTC()), queued);
            if (!queued) p.revision = active.revision;
            // Until launch, even a change between two valid readings cancels consent.
            // During the turn usage can advance. Settlement still checks every limit.
            if (running) p.readings = active.readings;
            return p == active;
        }
        catch (Exception) return false;
    }

    bool permits(Company c, SessionId id, AccountId account, string model, bool claim)
    {
        if (!matches(c, id) || running) return false;
        if (Clock.currTime(UTC()) >= expires || account != active.account || model != active.model || !unchanged(!claim))
        {
            finish(c, id, false);
            return false;
        }
        running = claim;
        return true;
    }

    void finish(Company c, SessionId id, bool success, string reported = null)
    {
        if (!matches(c, id)) return;
        scope (exit) { active = Attempt.init; running = false; }
        // A configured model is not evidence of what ran. Require the client's
        // actual identifier. Never infer equivalence from a family name.
        const release = running && success && reported.length && reported == active.model && unchanged(false);
        // The first commit records the decision. The common attempt ID joins
        // that decision to every exact receipt when sharing after interruption.
        foreach (a; active.affected)
        {
            auto company = a.member.company;
            company.db.tx({
                if (release) company.accounts.setHolds(a.account, null);
                company.events.emit(Emit(type: "account.retry_finished", entity: company.refer(a.account), explicitOnly: true,
                    summary: release ? "The confirmed Claude turn succeeded. The selected weekly holds ended."
                        : "Claude recovery could not be established. The holds remain and the retry cannot be repeated.",
                    payload: Json(["attempt": Json(attempt), "released": Json(release), "admin": Json(active.admin)])));
            });
        }
    }
}

unittest
{
    import core.time : hours;
    import std.exception : collectExceptionMsg;
    import std.file : tempDir, exists, rmdirRecurse;
    import std.path : buildPath;
    import vibe.data.json : parseJsonString;
    import headcount.agent : LiveTurn, TurnResult, TurnSink, TurnSpec, TurnLimit;
    import headcount.agent.readings : claudeReading;
    import headcount.company : testCompany, testPosition;
    import headcount.company.accounts : AccountSpec;
    import headcount.company.context : CompanyContext;
    import headcount.company.org : Hire;
    import headcount.db : now, timestamp;
    import headcount.host.dispatch : Dispatch;
    import headcount.host.run : Turns;
    import headcount.host.settle : Settle;
    import headcount.host.signins : SignIns;
    import headcount.tools : allTools;
    import headcount.tools.mcp : McpServer;

    static final class Fake : LiveTurn
    {
        TurnSink sink;
        bool refuse;
        string reported;
        TurnResult run()
        {
            sink.started("made-up", reported, null);
            if (refuse)
            {
                TurnResult r = {error: "usage limit"};
                r.limit = TurnLimit("Claude credits required", null, true, null, true);
                return r;
            }
            sink.received(0, "receipt");
            return TurnResult(completed: true);
        }
        bool steer(string text, bool urgent, string prompt, long[] chats, long receipt) => false;
        void abort() {}
    }

    foreach (scenario; ["success", "refusal", "restart", "changed", "missing", "mismatch", "interrupted", "absent", "returns", "disappears", "changes"])
    {
        const root = buildPath(tempDir, "retry-" ~ randomUUID().toString);
        scope (exit) if (exists(root)) rmdirRecurse(root);
        auto sharedAccounts = new SignIns((line) {});
        auto retry = new ClaudeRetry;
        ClaudeRetry.Member[] members;
        retry.members = () => members;
        scope (exit) foreach (m; members) m.company.close();
        const at = Clock.currTime(UTC());
        const until = (at + 2.hours).timestamp;
        const previous = (at - 1.hours).toUnixTime!long * 1000;
        auto limits = parseJsonString(`{"rate_limits_available":true,"rate_limits":{"five_hour":{"utilization":0},"seven_day":{"utilization":1},"model_scoped":[{"display_name":"Fable","utilization":0}],"extra_usage":{"is_enabled":false}}}`);
        auto opened = parseJsonString(`{"account":{"email":"synthetic@example.invalid","subscriptionType":"max"},"models":[{"value":"claude-fable-5-2"}]}`);
        const omitted = scenario == "absent" || scenario == "returns";
        if (omitted) limits["rate_limits"].remove("five_hour");
        auto read = claudeReading(opened, limits);
        foreach (ref w; read.windows) w.resets_at = until;
        if (scenario == "success")
        {
            // Round-trip through the same JSON the database retains.
            UsageReading stored(Json data)
            {
                Account a;
                a.usage_json = data.toString;
                return a.usage.get;
            }
            Json sample() => parseJsonString(`{"rate_limits_available":true,"rate_limits":{
                "five_hour":{"utilization":1},"seven_day":{"utilization":1},
                "seven_day_opus":{"utilization":1},"seven_day_sonnet":{"utilization":1},
                "model_scoped":[{"display_name":"Fable","utilization":1}],
                "seven_day_oauth_apps":{"utilization":1},"extra_usage":{"is_enabled":false}}}`);
            UsageReading measured(Json data)
            {
                auto rates = data["rate_limits"];
                foreach (name; ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet", "seven_day_oauth_apps"])
                    if (rates[name].type == Json.Type.object && rates[name]["resets_at"].type == Json.Type.undefined)
                        rates[name]["resets_at"] = until;
                rates["model_scoped"][0]["resets_at"] = until;
                return stored(parseJsonString(claudeReading(opened, data).toJson));
            }
            auto valid = measured(sample());
            capacity(valid, Clock.currTime(UTC()));
            assert(valid.seven_day_oauth_apps.get.utilization.get == 1 && valid.seven_day_oauth_apps.get.resets_at.get == until);
            auto legacy = parseJsonString(read.toJson);
            read.seven_day_oauth_apps = valid.seven_day_oauth_apps;
            foreach (i; 0 .. legacy["windows"].length) legacy["windows"][i].remove("utilization");
            auto previousReading = stored(legacy);
            assert(previousReading.retry_capacity && collectExceptionMsg(capacity(previousReading, Clock.currTime(UTC()))).canFind("Refresh"));
            foreach (key; ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet", "model_scoped", "seven_day_oauth_apps"])
            {
                auto data = sample();
                auto row = data["rate_limits"][key];
                if (key == "model_scoped") row = row[0];
                row["utilization"] = 100;
                row["utilization_precise"] = 99.9;
                auto full = measured(data);
                if (key == "five_hour") assert(full.windows[0].used.get == 99.9 && full.windows[0].utilization.get == 100);
                assert(collectExceptionMsg(capacity(full, Clock.currTime(UTC()))).length, key);
                row.remove("utilization");
                assert(collectExceptionMsg(capacity(measured(data), Clock.currTime(UTC()))).length, key);
            }
            foreach (reset; [Json(null), Json("invalid"), Json((at - 1.hours).timestamp)])
            {
                auto data = sample();
                data["rate_limits"]["seven_day_oauth_apps"]["resets_at"] = reset;
                assert(collectExceptionMsg(capacity(measured(data), Clock.currTime(UTC()))).length);
            }
            auto missing = sample();
            missing["rate_limits"].remove("five_hour");
            auto noFive = measured(missing);
            assert(noFive.five_hour_absent && !capacity(noFive, Clock.currTime(UTC())).canFind("claude:five_hour"));
            noFive.five_hour_absent = false; // earlier parsers could silently discard a broken row
            assert(collectExceptionMsg(capacity(noFive, Clock.currTime(UTC()))).canFind("Refresh"));
            missing["rate_limits"]["five_hour"] = Json(null);
            capacity(measured(missing), Clock.currTime(UTC()));
            foreach (bad; [Json("bad"), Json.emptyObject, parseJsonString(`{"utilization":"1"}`),
                    parseJsonString(`{"utilization":1,"resets_at":null}`), parseJsonString(`{"utilization":1,"resets_at":"bad"}`),
                    parseJsonString(`{"utilization":1,"resets_at":"2000-01-01T00:00:00Z"}`)])
            {
                missing["rate_limits"]["five_hour"] = bad;
                assert(collectExceptionMsg(capacity(measured(missing), Clock.currTime(UTC()))).length);
            }
        }
        auto paid = limits;
        paid["rate_limits"]["extra_usage"]["is_enabled"] = true;
        assert(!claudeReading(opened, paid).retry_capacity);
        paid["rate_limits"]["extra_usage"] = Json.emptyObject;
        assert(!claudeReading(opened, paid).retry_capacity);
        auto oldBuild = read;
        oldBuild.retry_capacity = false;
        assert(collectExceptionMsg(capacity(oldBuild, Clock.currTime(UTC()))).length);
        auto stale = read;
        stale.checked_at = (at - 1.hours).timestamp;
        assert(collectExceptionMsg(capacity(stale, at)).length);
        auto partial = read;
        partial.windows = read.windows[0 .. $ - 1];
        assert(collectExceptionMsg(capacity(partial, Clock.currTime(UTC()))).length);

        QuotaHold[] holds;
        foreach (offset; [0, 12000])
            holds ~= QuotaHold(until, "weekly limit", Nullable!(QuotaHold.Quota)(QuotaHold.Quota(previous + offset, null, false, true)));
        Dispatch[] dispatches;
        Turns[] runners;
        SessionId[] ids;
        AccountId[] accounts;
        string[] delivered;
        void add(string name)
        {
            auto c = testCompany();
            members ~= ClaudeRetry.Member(name, c);
            c.db.context = new CompanyContext(buildPath(root, name), name);
            c.accounts.hostAccount = "";
            AccountSpec accountSpec = {name: "shared", provider: "claude", kind: AccountKind.profile, value: buildPath(root, "profile")};
            auto account = c.accounts.define(accountSpec).id;
            accounts ~= account;
            sharedAccounts.join(c, (string accountName) {});
            c.org.hire(Hire(handle: "manu", kind: StaffKind.human));
            auto role = testPosition(c, "coder", "Coder", PositionId.init, "worker");
            auto who = c.org.hire(Hire(handle: "ada", kind: StaffKind.agent, position: "coder", manager: "manu")).id;
            ids ~= SessionId(c.db.insert("INSERT INTO sessions (staff_id,position_id,status,prompt,runtime,model,account_id,created_at,updated_at) VALUES (?,?,'queued',?,'claude','claude-fable-5-2',?,?,?)",
                who, role, "work-" ~ name, account, now(), now()));
            auto d = new Dispatch(c, (line) {}, (id, line) {});
            auto settle = new Settle(c, (line) {}, (id, line) {});
            auto turns = new Turns(c, settle, new McpServer(allTools()), (line) {}, (id, line) {});
            d.retry = turns.retry = retry;
            d.launch = &turns.launch;
            turns.ended = &d.ended;
            turns.make = (const Session s, TurnSpec spec, TurnSink sink) {
                assert(spec.prompt.canFind("work-" ~ name));
                delivered ~= name;
                auto fake = new Fake;
                fake.sink = sink;
                fake.refuse = scenario == "refusal";
                fake.reported = scenario == "missing" ? null : scenario == "mismatch" ? "claude-opus-5-5" : spec.model;
                return cast(LiveTurn) fake;
            };
            dispatches ~= d;
            runners ~= turns;
        }
        add("first");
        add("second");
        add("third");
        members[1].company.db.run("UPDATE sessions SET model='claude-opus-5-5' WHERE id=?", ids[1]);
        auto first = members[0].company;
        first.accounts.setUsage(accounts[0], read);
        first.accounts.setHolds(accounts[0], holds);
        sharedAccounts.share();
        void pass() { foreach (d; dispatches) d.pass(Clock.currTime(UTC())); }
        void drain()
        {
            foreach (turns; runners)
                while (turns.busy)
                {
                    assert(turns.mail.wait(10.seconds));
                    turns.mail.drain();
                }
        }
        pass();
        assert(!delivered.length);
        Json ask(string token = null) => retry.request(1, "first", ids[0].value, token);
        first.accounts.setHolds(accounts[0], holds ~ QuotaHold(until, "independent"));
        assert(collectExceptionMsg(ask()).canFind("Another refusal"));
        first.accounts.setHolds(accounts[0], holds);
        first.db.run("UPDATE staff SET status='paused' WHERE handle='ada'");
        assert(collectExceptionMsg(ask()).length);
        first.db.run("UPDATE staff SET status='active' WHERE handle='ada'");
        first.db.run("UPDATE sessions SET switch_json=? WHERE id=?", `{"provider_stop":{"message":"stop"}}`, ids[0]);
        assert(collectExceptionMsg(ask()).length);
        first.db.run("UPDATE sessions SET switch_json=NULL WHERE id=?", ids[0]);
        if (scenario == "success")
        {
            // Keep the reading time and display figure fixed. Both enforcement values leave room.
            const preview = ask()["confirm"].get!string;
            auto revised = first.accounts.get(accounts[0]).usage.get;
            assert(revised.seven_day_oauth_apps.get.utilization.get == 1);
            revised.seven_day_oauth_apps.get.utilization = 2.0;
            first.db.run("UPDATE accounts SET usage_json=? WHERE id=?", revised.toJson, accounts[0]);
            assert(collectExceptionMsg(ask(preview)).canFind("changed"));
            pass();
            assert(!delivered.length);
        }
        void changeFive()
        {
            auto other = members[1].company;
            auto current = other.accounts.get(accounts[1]).usage.get;
            if (omitted)
            {
                current.windows ~= UsageWindow(Nullable!string("claude:five_hour"), Nullable!long(18_000_000), "5-hour",
                    Nullable!double(1), Nullable!string(until), Nullable!double(1));
                current.five_hour_absent = false;
            }
            else if (scenario == "disappears")
            {
                current.windows = current.windows[1 .. $];
                current.five_hour_absent = true;
            }
            else current.windows[0].utilization = 2.0;
            capacity(current, Clock.currTime(UTC()));
            other.db.run("UPDATE accounts SET usage_json=? WHERE id=?", current.toJson, accounts[1]);
        }
        auto view = ask();
        assert(view["accounts"].length == 3 && view["holds"].length == 2);
        foreach (row; view["accounts"])
            assert(row["five_hour_reported"] == Json(!omitted) && row["reported_windows"].toString.canFind("claude:five_hour") == !omitted);
        if (scenario == "returns" || scenario == "disappears" || scenario == "changes")
        {
            const original = members[1].company.accounts.get(accounts[1]).usage_json.get;
            changeFive();
            assert(collectExceptionMsg(ask(view["confirm"].get!string)).canFind("changed"));
            members[1].company.db.run("UPDATE accounts SET usage_json=? WHERE id=?", original, accounts[1]);
            assert(ask(ask()["confirm"].get!string)["reserved"] == true);
            changeFive();
            pass();
            pass();
            assert(!delivered.length);
            foreach (i, m; members) assert(m.company.accounts.holds(m.company.accounts.get(accounts[i])) == holds);
            continue;
        }
        const old = view["confirm"].get!string;
        auto changed = first.accounts.get(accounts[0]).usage.get;
        changed.windows[0].used_pct = 2.0;
        first.db.run("UPDATE accounts SET usage_json=? WHERE id=?", changed.toJson, accounts[0]);
        assert(collectExceptionMsg(ask(old)).canFind("changed"));
        const token = ask()["confirm"].get!string;
        assert(collectExceptionMsg(retry.request(2, "first", ids[0].value, token)).length);
        assert(ask(token)["reserved"] == true && collectExceptionMsg(ask(token)).length);
        auto restarted = new ClaudeRetry;
        restarted.members = retry.members;
        assert(collectExceptionMsg(restarted.request(1, "second", ids[1].value, null)).canFind("already been spent"));
        if (scenario == "restart")
        {
            foreach (d; dispatches) d.retry = restarted;
            pass();
            assert(!delivered.length);
            continue;
        }
        if (scenario == "changed")
        {
            first.accounts.setHolds(accounts[0], holds ~ QuotaHold(until, "new limit"));
            pass();
            assert(!delivered.length);
            continue;
        }
        pass();
        pass();
        assert(delivered == ["first"]);
        auto second = members[1].company;
        if (scenario == "interrupted")
            second.db.run(`CREATE TRIGGER interrupt_release BEFORE UPDATE OF usage_json ON accounts BEGIN SELECT RAISE(ABORT,'simulated interruption'); END`);
        drain();
        if (scenario == "interrupted")
        {
            second.db.run("DROP TRIGGER interrupt_release");
            assert(!first.accounts.holds(first.accounts.get(accounts[0])).length);
            assert(second.accounts.holds(second.accounts.get(accounts[1])) == holds);
            auto later = holds[0];
            later.quota.get.since += 24000;
            auto other = QuotaHold(until, "independent");
            second.accounts.setHolds(accounts[1], holds ~ [later, other]);
            auto after = new SignIns((line) {});
            foreach (i, m; members)
            {
                after.join(m.company, (string name) {});
                dispatches[i].retry = restarted;
            }
            after.share();
            after.share();
            foreach (i, m; members) assert(m.company.accounts.holds(m.company.accounts.get(accounts[i])) == [later, other]);
            pass();
            assert(delivered == ["first"] && first.sessions.get(ids[0]).status == SessionStatus.idle);
            continue;
        }
        sharedAccounts.share();
        if (scenario == "missing" || scenario == "mismatch")
        {
            pass();
            assert(delivered == ["first"] && first.sessions.get(ids[0]).status == SessionStatus.idle);
            foreach (i, m; members) assert(m.company.accounts.holds(m.company.accounts.get(accounts[i])) == holds);
            continue;
        }
        pass();
        drain();
        pass();
        if (scenario == "refusal")
        {
            assert(delivered == ["first"] && first.sessions.get(ids[0]).status == SessionStatus.queued);
            assert(first.accounts.holds(first.accounts.get(accounts[0])).length == 3);
        }
        else
        {
            assert(delivered == ["first", "second", "third"]);
            foreach (i, m; members) assert(m.company.sessions.get(ids[i]).status == SessionStatus.idle);
        }
    }
}
