// Transactional vault bundles for ticket evidence. The ordinary vault_store migration is tracked separately.
import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR, now } from './db.ts';
import type { Harness } from './harness.ts';

/** Stage bounded files, then commit their vault row and dependent rows together after the final rename.
 * A crash before COMMIT can leave an orphan bundle, as with conversation attachments.
 */
export function retainVaultBundle<T>(h: Harness, p: {
  title: string; note?: string; by: number; sessionId?: number; ticket: number; files: Record<string, Buffer>;
}, commit: (vaultId: number) => T): T {
  const root = join(DATA_DIR, 'vault'), temp = join(root, `.bundle-${randomUUID()}.tmp`);
  let final: string | undefined;
  try {
    mkdirSync(temp, { recursive: true });
    let bytes = 0;
    for (const [name, content] of Object.entries(p.files)) {
      if (!/^[a-z0-9][a-z0-9.-]*$/i.test(name)) throw new Error('Invalid vault bundle filename.');
      writeFileSync(join(temp, name), content); bytes += content.length;
    }
    return h.db.tx(() => {
      const vid = h.db.insert('INSERT INTO vault (title,description,rel_path,staff_id,session_id,ticket_id,created_at) VALUES (?,?,?,?,?,?,?)',
        p.title, p.note ?? '', '', p.by, p.sessionId ?? null, p.ticket, now());
      const rel = join(String(vid), 'command-result');
      final = join(root, rel); mkdirSync(join(root, String(vid)), { recursive: true });
      renameSync(temp, final);
      h.db.run('UPDATE vault SET rel_path=?, bytes=? WHERE id=?', rel, bytes, vid);
      return commit(vid);
    });
  } catch (e) {
    rmSync(temp, { recursive: true, force: true });
    if (final) rmSync(final, { recursive: true, force: true });
    throw e;
  }
}
