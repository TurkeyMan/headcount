import type { Harness } from '../src/harness.ts';

export function seedKnowledgeFixture(h: Harness) {
  h.definePosition({ slug: 'principal', title: 'Principal', can_manage: true });
  h.definePosition({ slug: 'coder', title: 'Coder', kind: 'worker', reports_to: 'principal' });
  h.hire({ handle: 'tester', name: 'Tester', kind: 'human', position: 'principal' });
  h.hire({ handle: 'alice', name: 'Alice', kind: 'agent', position: 'coder' });
  h.hire({ handle: 'bob', name: 'Bob', kind: 'agent', position: 'coder' });
  const by = h.staff('tester').id;
  h.kbWrite({ by, slug: 'retry-policy', title: 'Retry policy', body: 'Backoff retry rules.', tags: ['shared', 'policy'] });
  h.kbWrite({ by, slug: 'governance', title: 'Governance policy', body: 'Governance rules.', tags: ['policy', 'governance'] });
  h.kbWrite({ by, slug: 'archived-retry', title: 'Archived retry', body: 'Obsolete retry rules.', tags: ['shared', 'legacy'] });
  h.kbArchive('archived-retry', by);
  const conv = h.openConversation({ by: h.staff('alice').id, title: 'Retry decision', members: ['bob'], tags: ['shared', 'decision'], message: 'Retry message one.' });
  h.post(conv, h.staff('bob').id, 'Retry message two. Snippetonlyword.');
  const ticket = h.createTicket({ by, title: 'Retry implementation', brief: 'Backoff retry delivery.', tags: ['shared', 'task'] });
  const untagged = h.createTicket({ by, title: 'Miscellaneous untagged ticket', brief: 'No tags attached.' });
  return { by, conv, ticket, untagged };
}
