// Reads only an explicitly supplied Harness; never opens a DB or selects DEFAULT_COMPANY.
import type { Harness } from './harness.ts';
import type { Snapshot } from './company-bootstrap.ts';
export function bootstrapSnapshot(h: Harness): Snapshot {
  return h.db.tx(() => ({ companyId: h.context.id, home: h.context.home,
    staff: h.db.all('SELECT id,handle,status FROM staff ORDER BY id'),
    projects: h.db.all('SELECT id,slug,name,description,lead_id,status FROM projects ORDER BY id'),
    milestones: h.db.all('SELECT id,project_id,title,status,due_at FROM milestones ORDER BY id'),
    tickets: h.db.all<Omit<Snapshot['tickets'][number], 'checks' | 'dependsOn'>>(
      'SELECT id,project_id,milestone_id,title,brief,owner_id,assignee_id,workdirs,kind,status FROM tickets ORDER BY id').map(t => ({ ...t,
        checks: h.db.all<{text:string}>("SELECT text FROM items WHERE owner_type='ticket' AND owner_id=? AND kind='check' AND state<>'struck' ORDER BY id", t.id).map(x => x.text),
        dependsOn: h.db.all<{depends_on:number}>('SELECT depends_on FROM ticket_deps WHERE ticket_id=? ORDER BY depends_on', t.id).map(x => x.depends_on) }))
  }));
}
