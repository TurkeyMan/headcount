# Involving a teammate or human

- **A choice:** use `ask_decision`, with the context, why it is theirs to decide, and concrete options. Example: which switch configuration to use.
- **A one-off human action:** use `ask_assistance`, with instructions and outcomes. Example: plug one cable into port 3 and confirm.
- **Several rounds of joint work:** use `conv_open` for a new purpose-named 1:1 chat with the teammate or human. Give the goal, why joint work is needed, and the first step; keep follow-up in that chat. Example: try cable arrangements together and check the link after each change.

Example collaboration opener, titled **Test switch cable arrangements**:

> Let's find which cable arrangement restores the link. I can read the switch state, but need you to move cables while we compare results. First, connect the uplink to port 3 and tell me when it is ready.

Use the existing chat for follow-up. A collaboration chat is not a decision or assistance request; opening it does not imply a choice has been made or an action completed.

When opening human collaboration that needs their attention, supply `collaboration_id` to `conv_open` as an active agent with one active human, a purpose title and an opening message. The human receives one collaboration alert whose action opens that new chat. Ordinary chats keep their existing notification behavior. Use a stable key for retries: the same initiator, key and intent return the original chat without another message or alert; changed intent is refused. A new key creates a new chat even if an ordinary DM already exists.

Retry identity survives process and session restarts in the `collaboration.requested` event payload. Deduplication lasts as long as that event row exists; purging it allows the key to create another chat. Opening the alert does not acknowledge it; explicit acknowledgment marks only the displayed collaboration-alert range.
