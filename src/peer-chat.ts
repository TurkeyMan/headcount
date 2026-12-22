// The only cross-company operation is delivery into a linked chat. Each side owns its own IDs and notice.
import { randomUUID } from 'node:crypto';
import { now } from './db.ts';
import { HarnessError, type Harness, type Staff } from './harness.ts';

type Link = {
  conversation_id: number; link: string; local_staff: number;
  peer_company: string; peer_staff: number; peer_handle: string;
};
type Delivery = Link & {
  delivery: string; opening: number; urgent: number; title: string; agenda: string;
  body: string | null; created_at: string; handle: string; kind: Staff['kind'];
};

const unavailable = () => new HarnessError('Cross-company recipient unavailable.');
const address = (company: string, handle: string) => `@${company}:${handle}`;

// Apply before LIMIT, including on discover and FTS paths. An unbound reader gets ordinary chats only.
export const visibleConversation = 'NOT EXISTS (SELECT 1 FROM peer_chats pc WHERE pc.conversation_id=c.id AND pc.local_staff IS NOT ?)';

export class PeerChats {
  private h: Harness;
  // Only Serve supplies a route, from the companies it actually schedules.
  route?: (company: string) => Harness | undefined;

  constructor(h: Harness) { this.h = h; }

  link(id: number, caller?: number) {
    const link = this.h.db.get<Link>('SELECT * FROM peer_chats WHERE conversation_id=?', id);
    if (link && caller !== undefined && link.local_staff !== caller) throw new HarnessError(`No such conversation: C-${id}`);
    return link;
  }

  metadata(id: number) {
    const link = this.link(id);
    if (!link) return { members: this.h.members(id).map(m => '@' + m.handle) };
    const local = this.h.staff(link.local_staff);
    const pending = this.h.db.get<{ retry_at: string | null }>(
      'SELECT retry_at FROM peer_chat_outbox WHERE conversation_id=? ORDER BY id LIMIT 1', id);
    return { cross_company: true, members: ['@' + local.handle, address(link.peer_company, link.peer_handle)],
      delivery: pending ? pending.retry_at ? 'failed' : 'queued' : 'delivered' };
  }

  private sender(by: number, sessionId?: number) {
    const author = this.h.staff(by);
    if (author.status !== 'active' || author.deleted_at) throw unavailable();
    if (author.kind === 'human') return author;
    const session = this.h.activeSession(by);
    if (sessionId !== undefined && session?.id !== sessionId) throw unavailable();
    const seats = this.h.seatsOf(by);
    const role = session?.position_id ? seats.find(p => p.id === session.position_id) : seats[0];
    if (role?.cross_company_send !== 1 || role.deleted_at)
      throw new HarnessError('Your current role does not allow cross-company sends.');
    return author;
  }

  private create(link: string, local: number, company: string, peer: Pick<Staff, 'handle' | 'id'>, title: string, agenda: string) {
    const id = this.h.createChat(local, title, agenda, 'chat', [local]);
    this.h.db.run(`INSERT INTO peer_chats (conversation_id,link,local_staff,peer_company,peer_staff,peer_handle)
      VALUES (?,?,?,?,?,?)`, id, link, local, company, peer.id, peer.handle);
    return id;
  }

  open(p: Parameters<Harness['openConversation']>[0]) {
    return this.h.db.tx(() => {
      const author = this.sender(p.by, p.sessionId);
      const match = /^@([A-Za-z0-9][A-Za-z0-9._-]{0,127}):([a-z0-9][a-z0-9_-]*)$/i.exec(p.members[0]);
      if (!match || p.members.length !== 1 || (p.kind && p.kind !== 'chat') || p.images?.length ||
          p.tags?.length || p.about?.length || p.collaboration_id !== undefined)
        throw new HarnessError('Use one @company:handle with text only. Peer chats do not accept tags, links or collaboration alerts.');
      const [, company, handle] = match;
      if (company === this.h.context.id) throw new HarnessError('Use a plain @handle in your own company.');
      const destination = this.route?.(company);
      const peer = destination?.db.get<Pick<Staff, 'id' | 'handle'>>(`SELECT id,handle FROM staff WHERE handle=? AND deleted_at IS NULL AND status<>'retired'`, handle.toLowerCase());
      if (!peer) throw unavailable();
      const title = p.title?.trim() || `${address(this.h.context.id, author.handle)} ↔ ${address(company, peer.handle)}`;
      const id = this.create(randomUUID(), author.id, company, peer, title, p.agenda ?? '');
      this.queue(id, author, p.message || null, true, !!p.urgent);
      return id;
    });
  }

  post(link: Link, by: number, body: string, urgent: boolean, sessionId?: number) {
    return this.h.db.tx(() => {
      const author = this.sender(by, sessionId);
      const peer = this.route?.(link.peer_company);
      if (!peer) throw unavailable();
      // Keep the two transcripts in the same order if the opposite direction is still recovering.
      const pending = peer.db.get<{ delivery: string }>(`SELECT delivery FROM peer_chat_outbox JOIN peer_chats USING(conversation_id)
        WHERE link=? ORDER BY id DESC LIMIT 1`, link.link);
      if (pending && !this.h.db.get('SELECT 1 FROM peer_chat_received WHERE delivery=?', pending.delivery))
        throw new HarnessError('An incoming message is still in transit. Try your reply again after delivery.');
      if (!body.trim()) throw new HarnessError('A peer message needs text.');
      this.h.checkChatBurst(link.conversation_id, author);
      return this.queue(link.conversation_id, author, body, false, urgent)!;
    });
  }

  private queue(id: number, author: Staff, body: string | null, opening: boolean, urgent: boolean) {
    let message: number | null = null;
    if (body !== null) {
      message = this.h.db.insert('INSERT INTO messages (conversation_id,author_id,body,created_at) VALUES (?,?,?,?)',
        id, author.id, body, now());
      this.h.indexMessage(id, message, author.id, body);
    }
    this.h.db.run(`INSERT INTO peer_chat_outbox (delivery,conversation_id,message_id,opening,urgent)
      VALUES (?,?,?,?,?)`, randomUUID(), id, message, Number(opening), Number(urgent));
    return message;
  }

  // No destination writes until the source commit. Only the oldest outstanding delivery per chat can run.
  drain() {
    const db = this.h.db;
    if (!this.route || db.raw.isTransaction) return;
    const deliveries = db.all<Delivery>(`SELECT p.*, o.delivery, o.opening, o.urgent, c.title, c.agenda, m.body,
        COALESCE(m.created_at,c.created_at) created_at, s.handle, s.kind
      FROM peer_chat_outbox o JOIN peer_chats p USING(conversation_id)
      JOIN conversations c ON c.id=p.conversation_id JOIN staff s ON s.id=p.local_staff
      LEFT JOIN messages m ON m.id=o.message_id
      WHERE (o.retry_at IS NULL OR o.retry_at<=?) AND NOT EXISTS
        (SELECT 1 FROM peer_chat_outbox older WHERE older.conversation_id=o.conversation_id AND older.id<o.id)
      ORDER BY o.id LIMIT 32`, now());
    for (const item of deliveries) {
      try {
        const destination = this.route(item.peer_company);
        if (!destination) throw unavailable();
        destination.peerChats.receive(this.h.context.id, item);
        db.run('DELETE FROM peer_chat_outbox WHERE delivery=?', item.delivery);
      } catch {
        // A lost acknowledgement is safe. The peer records the receipt in the same transaction as its notice.
        db.run('UPDATE peer_chat_outbox SET retry_at=? WHERE delivery=?', new Date(Date.now() + 10_000).toISOString(), item.delivery);
      }
    }
  }

  private receive(company: string, item: Delivery) {
    const { db } = this.h;
    db.tx(() => {
      if (db.get('SELECT 1 FROM peer_chat_received WHERE delivery=?', item.delivery)) return;
      const local = this.h.staff(item.peer_staff);
      if (local.handle !== item.peer_handle || local.deleted_at || local.status === 'retired') throw unavailable();
      const link = db.get<Link>('SELECT * FROM peer_chats WHERE link=?', item.link);
      if (!link && !item.opening) throw unavailable();
      if (link && (link.local_staff !== local.id || link.peer_company !== company || link.peer_staff !== item.local_staff))
        throw unavailable();
      const id = link?.conversation_id ?? this.create(item.link, local.id, company,
        { id: item.local_staff, handle: item.handle }, item.title, item.agenda);
      const author = address(company, item.handle);
      let message: number | undefined;
      if (item.body !== null) {
        message = db.insert('INSERT INTO messages (conversation_id,remote_author,remote_kind,body,created_at) VALUES (?,?,?,?,?)',
          id, author, item.kind, item.body, item.created_at);
        this.h.indexMessage(id, message, null, item.body);
      }
      const ref = message ? `C-${id}:${message}` : `C-${id}`;
      const text = (item.body ?? (item.agenda || item.title)).replace(/\s+/g, ' ').trim();
      this.h.emit({ type: message ? 'message.posted' : 'conversation.opened', entity: ['conversation', id],
        explicitOnly: true, notify: [local.id], urgent: !!item.urgent, summary: 'Cross-company chat',
        noticeBody: `${author} in ${ref} (cross-company, references belong to ${company}): ${text.slice(0, 700)}${text.length > 700 ? '…' : ''}` });
      db.run('INSERT INTO peer_chat_received (delivery,conversation_id) VALUES (?,?)', item.delivery, id);
    });
  }
}
