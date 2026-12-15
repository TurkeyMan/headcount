// Delivery policy shared by host scheduling and idle-session guards. Notices are retained;
// lazy ones ride along with the next actionable wake, regardless of how many accumulate.
// staff.deleted / staff.delete_incomplete (T-237): the purge's audit trail; never a reason to wake or steer anyone.
export const LAZY_TYPES = ['staff.paused', 'staff.resumed', 'rest.noted', 'position.context_changed', 'staff.deleted', 'staff.delete_incomplete', 'worker.progress'];
/** Event types that are for awareness only: delivered with the next wake-up, never a reason for one.
 * review.rebased (T-243): a trivial rebase kept the reviewer's PASS; nothing for them to do. */
export const QUIET_TYPES = ['ticket.landed', 'session.recovered', 'review.rebased'];

/** SQL over a notice `n` joined to its event `e`. Urgency always wins. */
export function awarenessNoticeSql(types: string[] = []) {
  const values = JSON.stringify([...new Set([...LAZY_TYPES, ...types])]).replaceAll("'", "''");
  const delivery = "COALESCE(json_extract(e.payload, '$.delivery'), '')";
  return `(n.urgent=0 AND (${delivery}='fyi'
    OR (${delivery}<>'batched' AND e.type IN (SELECT value FROM json_each('${values}')))
    OR EXISTS (SELECT 1 FROM json_each(e.payload, '$.lazyFor') WHERE value=n.staff_id)))`;
}

/** Ticket notices and explicitly batched notices have a bounded wake deadline. */
export function batchedNoticeSql() {
  return `(n.urgent=0 AND NOT ${awarenessNoticeSql(QUIET_TYPES)}
    AND (e.entity_type='ticket' OR COALESCE(json_extract(e.payload, '$.delivery'), '')='batched'))`;
}
