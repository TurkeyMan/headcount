// Transactional vault bundles for ticket evidence. The ordinary vault_store migration is tracked separately.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { now } from './db.ts';
import type { Harness } from './harness.ts';

/** Stage bounded files, then commit their vault row and dependent rows together after the final rename.
 * Files always go under the bound company's vault (h.context.vaultDir), never the process-wide default home.
 * A crash before COMMIT can leave an orphan bundle, as with conversation attachments. Cleanup only removes
 * what this call created: a pre-existing destination (orphan or otherwise) is never deleted; the call fails
 * and names it so an operator can inspect it.
 */
export function retainVaultBundle<T>(h: Harness, p: {
  title: string; note?: string; by: number; sessionId?: number; ticket: number; files: Record<string, Buffer>;
}, commit: (vaultId: number) => T): T {
  const root = h.context.vaultDir, temp = join(root, `.bundle-${randomUUID()}.tmp`);
  let final: string | undefined, parent: string | undefined, createdParent = false;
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
      const rel = join(String(vid), 'command-result'), dest = join(root, rel);
      parent = join(root, String(vid));
      if (existsSync(dest)) throw new Error(`Vault destination already exists and was left untouched: ${dest}`);
      createdParent = !existsSync(parent);
      mkdirSync(parent, { recursive: true });
      renameSync(temp, dest);
      final = dest; // only set once this call owns the destination
      h.db.run('UPDATE vault SET rel_path=?, bytes=? WHERE id=?', rel, bytes, vid);
      return commit(vid);
    });
  } catch (e) {
    rmSync(temp, { recursive: true, force: true });
    if (final) rmSync(final, { recursive: true, force: true });
    if (createdParent && parent) { try { rmdirSync(parent); } catch { /* not empty or already gone: leave it */ } }
    throw e;
  }
}
