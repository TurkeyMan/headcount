/// Tools for decisions and assistance asked of someone.
module headcount.tools.requests;

import std.algorithm : map;
import std.array : array;
import std.typecons : Nullable;

import headcount.company.requests : AnswerDecision, AskAssistance, AskDecision, Asked, RequestFilter, RequestView, Revised, ReviseDecision;
import headcount.company.types;
import headcount.tools : Caller, Choice, doc, optional, RefArg, tool;

alias thisModule = headcount.tools.requests;

private enum WORKING_ON = "A brief of your session for someone who has not seen it, in one or two sentences: the task you are on, for whom, and how far along it is";

private string[] texts(Choice[] choices) => choices.map!(c => c.text).array;

struct AskDecisionArgs
{
    @doc(WORKING_ON) string working_on;
    @doc("Everything the decider needs in order to choose without opening your session. For a simple choice, two or three sentences. For a complex one, short paragraphs: what you found, the constraints, what each direction costs or risks, and what you would do if nobody answered. Up to 2500 characters; longer material goes in refs")
    string context;
    @doc("Why this is theirs to decide and not yours, in one line: e.g. it changes scope, spends money, trades one team against another, or goes against an instruction you were given. If you cannot say why, decide it yourself")
    string why_yours;
    @doc("Things worth opening before deciding: tickets (T-12), conversations (C-5), articles (kb:slug), vault items (V-3)") @optional string[] refs;
    @doc("The one question to be decided, in one line") string question;
    @doc(`Two to four concrete choices, your recommendation first. Write each as the choice, then its consequence after a colon, e.g. "Raise to 5 for the vendor only: meets the contract, no change for our users". "Something else" is always offered; do not add it`)
    Choice[] options;
    @doc(`"manager" (default), "human", or a handle`) Nullable!string to;
    @doc("Related ticket") Nullable!RefArg ticket;
}

@tool("ask_decision", "Ask one person for a decision you need before you can go on. Use this, not a chat message, whenever you are stopped on a choice that is theirs to make: it shows them a card and marks you as waiting on them. The reader has not seen your session and may not know what you are doing, so the card must stand on its own: what you are working on, why the decision is theirs and not yours, the context they need to decide well, the question, the options. If you are asking, the choice is not trivial, so give real substance in the context: facts, constraints and the trade-off, not a restatement of the question. Do not ask for decisions that are within your own remit. The answer arrives as a notice. For an open-ended problem or something that needs discussion, use escalate instead.")
Asked askDecision(ref Caller c, AskDecisionArgs a)
{
    AskDecision p = {
        by: c.staff, to: a.to.get(null), working_on: a.working_on, why_yours: a.why_yours, refs: a.refs, situation: a.context, question: a.question, options: texts(a.options),
        ticket_id: a.ticket.isNull ? TicketId.init : TicketId(a.ticket.get.id), session_id: c.session,
    };
    return c.company.requests.askDecision(p);
}

struct AskAssistanceArgs
{
    @doc(WORKING_ON) string working_on;
    @doc(`What you need done, in one line, e.g. "Plug the test phone into the build machine"`) string summary;
    @doc("Step by step, what they must do and how they can tell it worked. Up to 2500 characters; longer material goes in refs") string instructions;
    @doc(`One to four buttons they can answer with, e.g. ["Done: phone connected", "No phone available"]. Default ["I did it"]. They can always write their own answer`)
    @optional string[] outcomes;
    @doc("Things worth opening first: tickets (T-12), conversations (C-5), articles (kb:slug), vault items (V-3)") @optional string[] refs;
    @doc(`"human" (default: the nearest human), "manager", or a handle`) Nullable!string to;
    @doc("Related ticket") Nullable!RefArg ticket;
}

@tool("ask_assistance", `Ask a human for a one-off action only they can do: plug in one cable, sign in somewhere, grant access, approve a purchase, restart something outside your reach. For several rounds of joint work, open a new purpose-named 1:1 collaboration chat with conv_open and keep follow-up there. They get a card with your instructions and one button per outcome (default "I did it"), and can instead write why they could not. You are marked as waiting on them; the answer arrives as a notice. Same records as ask_decision (D-n), so decision_list and decision_withdraw work on it. For a choice between options use ask_decision instead.`)
Asked askAssistance(ref Caller c, AskAssistanceArgs a)
{
    AskAssistance p = {
        by: c.staff, to: a.to.get(null), working_on: a.working_on, instructions: a.instructions, summary: a.summary, outcomes: a.outcomes, refs: a.refs,
        ticket_id: a.ticket.isNull ? TicketId.init : TicketId(a.ticket.get.id), session_id: c.session,
    };
    return c.company.requests.askAssistance(p);
}

struct DecisionAnswer
{
    @doc("D-n") string request;
    @doc("Option letter: a, b, c or d") Nullable!string choice;
    @doc("Your own answer, or a qualification of the option picked") Nullable!string answer;
    @doc("Required: the card value of the version you read (in the request notice, decision_get or decision_list). Never fetch a fresh one just to make an old answer pass")
    Nullable!string expected_card;
}

@tool("decision_answer", "Answer a decision or assistance request someone asked of you (D-n): pick one of its options or outcomes by letter, write your own answer (e.g. why you could not), or both. Quote the card of the version you read: if the asker revised or withdrew it since, the answer is refused and you read it again. The asker is notified at once.")
string decisionAnswer(ref Caller c, DecisionAnswer a)
{
    return c.company.requests.answer(AnswerDecision(c.staff, RequestId(parseId(a.request)), a.choice.get(null), a.answer.get(null), a.expected_card.get(null)));
}

struct DecisionRevise
{
    @doc("D-n") string request;
    @doc("The card value of the version you are revising (decision_get shows it)") string expected_card;
    @doc("One line for the decider: what changed and why") string note;
    @doc("New context (for assistance: the instructions), whole, up to 2500 characters") Nullable!string context;
    @doc("New question (for assistance: the one-line summary of what you need)") Nullable!string question;
    @doc("New options, whole list, your recommendation first (for assistance: the outcomes)") Nullable!(Choice[]) options;
    Nullable!string working_on;
    @doc("Decisions only") Nullable!string why_yours;
    @doc("New refs, whole list") Nullable!(string[]) refs;
}

@tool("decision_revise", "Revise an open decision or assistance request you asked (D-n), usually after a question in its side-chat changed what you need. Give only what changes; the previous version is kept in the side-chat and history, the decider is told, and answers to the older version are refused. If the discussion changes nothing, reply in the side-chat that it stands instead.")
Revised decisionRevise(ref Caller c, DecisionRevise a)
{
    Nullable!(string[]) options;
    if (!a.options.isNull) options = texts(a.options.get);
    ReviseDecision p = {
        by: c.staff, id: RequestId(parseId(a.request)), expected_card: a.expected_card, note: a.note, working_on: a.working_on, why_yours: a.why_yours, context: a.context,
        question: a.question, options: options, refs: a.refs,
    };
    return c.company.requests.revise(p);
}

@tool("decision_withdraw", "Withdraw a decision request of yours that no longer needs an answer. The decider is told, and an answer to it is refused.")
string decisionWithdraw(ref Caller c, DecisionGet a)
{
    return c.company.requests.withdraw(c.staff, RequestId(parseId(a.request)));
}

struct DecisionList
{
    RequestView[] asked_of_you, asked_by_you;
}

@tool("decision_list", "Decisions waiting: those asked of you, and those you asked that are still open. Each shows its current card and any earlier versions.")
DecisionList decisionList(ref Caller c)
{
    return DecisionList(c.company.requests.list(RequestFilter(to: c.staff)), c.company.requests.list(RequestFilter(asker: c.staff)));
}

struct DecisionGet
{
    @doc("D-n") string request;
}

@tool("decision_get", "One decision or assistance request (D-n) you asked, were asked or manage: its current version and card, status, answer, and earlier versions.")
RequestView decisionGet(ref Caller c, DecisionGet a)
{
    return c.company.requests.show(c.staff, RequestId(parseId(a.request)));
}

unittest
{
    import std.algorithm : canFind, startsWith;
    import std.exception : collectExceptionMsg;

    import vibe.data.json : Json;

    import headcount.company : testCompany;
    import headcount.company.org : Hire;
    import headcount.company.requests : AskDecision;
    import headcount.tools : allTools;

    auto company = testCompany();
    const manu = company.org.hire(Hire(handle: "manu", kind: StaffKind.human)).id, ada = company.org.hire(Hire(handle: "ada", kind: StaffKind.agent)).id;
    auto tools = allTools();
    auto asManu = Caller(company, manu), asAda = Caller(company, ada);

    assert(tools.call(asManu, "decision_list").value["asked_of_you"].length == 0);
    assert(collectExceptionMsg(tools.call(asManu, "nope")) == "No such tool: nope");
    assert(collectExceptionMsg(tools.call(asManu, "decision_get")) == "Bad arguments for decision_get: request: Invalid input: expected string, received undefined");
    assert(collectExceptionMsg(tools.call(asManu, "decision_get", Json(["request": Json(4)]))) == "Bad arguments for decision_get: request: Invalid input: expected string, received number");
    assert(collectExceptionMsg(tools.call(asManu, "decision_get", Json(["request": Json("D-9")]))) == "No such request: D-9");

    // Ask, revise, answer; a second one is withdrawn.
    auto ask = Json(["working_on": Json("The store, for Manu; half done."), "context": Json("Rows can be read by name or by position. By name survives a changed column order."),
        "why_yours": Json("It fixes the store's interface for everyone."), "question": Json("Read rows by name?"), "options": Json([Json("By name: slower, safer"), Json("By position: faster")]),
        "to": Json("manu")]);
    auto asked = tools.call(asAda, "ask_decision", ask).value;
    assert(asked["request"] == "D-1");
    auto open = tools.call(asManu, "decision_list").value["asked_of_you"];
    assert(open.length == 1 && tools.call(asAda, "decision_list").value["asked_by_you"].length == 1);
    const card = tools.call(asManu, "decision_get", Json(["request": Json("D-1")])).value["card"].get!string;
    auto revised = tools.call(asAda, "decision_revise", Json(["request": Json("D-1"), "expected_card": Json(card), "note": Json("Sharper question"), "question": Json("Read rows by column name?")])).value;
    assert(revised["request"] == "D-1" && revised["card"].get!string != card);
    assert(collectExceptionMsg(tools.call(asManu, "decision_answer", Json(["request": Json("D-1"), "choice": Json("a"), "expected_card": Json(card)]))).length);
    assert(tools.call(asManu, "decision_answer", Json(["request": Json("D-1"), "choice": Json("a"), "expected_card": revised["card"]])).text.length);
    assert(tools.call(asManu, "decision_list").value["asked_of_you"].length == 0);
    auto help = tools.call(asAda, "ask_assistance", Json(["working_on": Json("The store, for Manu; half done."), "summary": Json("Plug in the test phone"), "instructions": Json("Use the left port on the build machine, then check that the phone shows as connected.")])).value;
    assert(help["request"] == "D-2" && tools.call(asAda, "decision_withdraw", Json(["request": Json("D-2")])).text.length);
    assert(tools.call(asAda, "decision_list").value["asked_by_you"].length == 0);

    // A choice may come in two parts, new or revised. No other text may.
    auto parts = Json(["label": Json("By name"), "description": Json("slower, safer")]), said = ask.clone;
    said["options"] = Json([parts, Json("By position: faster")]);
    assert(tools.call(asAda, "ask_decision", said).value["request"] == "D-3");
    auto shown = tools.call(asManu, "decision_get", Json(["request": Json("D-3")]));
    assert(shown.text.canFind("By name: slower, safer"));
    parts["description"] = "still safer";
    tools.call(asAda, "decision_revise", Json(["request": Json("D-3"), "expected_card": shown.value["card"], "note": Json("Clearer"), "options": Json([parts, Json("By position: faster")])]));
    assert(tools.call(asManu, "decision_get", Json(["request": Json("D-3")])).text.canFind("By name: still safer"));
    said["question"] = parts;
    assert(collectExceptionMsg(tools.call(asAda, "ask_decision", said)) == "Bad arguments for ask_decision: question: Invalid input: expected string, received object");
    assert(collectExceptionMsg(tools.call(asAda, "conv_open", Json(["members": Json([Json("manu")]), "message": parts])))
        == "Bad arguments for conv_open: message: Invalid input: expected string, received object");
    said["question"] = "Which?";
    said["options"] = Json([Json(["label": Json("By name")]), Json("By position: faster")]);
    assert(collectExceptionMsg(tools.call(asAda, "ask_decision", said)).startsWith("Bad arguments for ask_decision: options"));
}
