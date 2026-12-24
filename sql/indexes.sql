-- Indexes this backend adds to the shared schema. schema.sql is generated from the Node backend and is
-- not edited by hand; these are kept apart so that it can be regenerated. They change no data, and a
-- database that has them reads the same from either backend.

-- "What happened to this ticket": sign-off, landing, review requests and rebases are all found this way.
CREATE INDEX IF NOT EXISTS events_entity ON events(entity_type, entity_id, type);
-- A ticket's log, on every ticket page.
CREATE INDEX IF NOT EXISTS ticket_log_ticket ON ticket_log(ticket_id);
-- Links are read from both ends; the table's key covers only the "from" end.
CREATE INDEX IF NOT EXISTS links_to ON links(to_type, to_id);
-- "The latest event of this kind", and every scan for one kind of event.
CREATE INDEX IF NOT EXISTS events_type ON events(type, id);
-- A person's notices, newest first: the inbox.
CREATE INDEX IF NOT EXISTS notices_staff ON notices(staff_id, id);
-- Who last spoke in a conversation, and when each member last did.
CREATE INDEX IF NOT EXISTS messages_conv_author ON messages(conversation_id, author_id, id);
-- The round an approving review belongs to, for a signed-off ticket.
CREATE INDEX IF NOT EXISTS review_rounds_result ON review_rounds(result_event_id);
-- What a member did, newest first.
CREATE INDEX IF NOT EXISTS events_actor ON events(actor_id, id);
-- The open tickets a person works on, and those they answer for: on their page and before each of their turns.
CREATE INDEX IF NOT EXISTS tickets_assignee ON tickets(assignee_id, status);
CREATE INDEX IF NOT EXISTS tickets_owner ON tickets(owner_id, status);
