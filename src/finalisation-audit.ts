// Separate entry point avoids opening the live Harness database even for --help.
import { readFileSync } from 'node:fs';
import { auditFinalisation } from './finalisation.ts';

const args = process.argv.slice(2);
if (args.length !== 1 || args[0] === '--help') {
  console.log('Usage: node src/finalisation-audit.ts <manifest.json>\nRead-only dry-run; never deletes, changes refs, runs processes or opens the harness database.');
  process.exitCode = args[0] === '--help' ? 0 : 2;
} else {
  try { console.log(JSON.stringify(auditFinalisation(JSON.parse(readFileSync(args[0]!, 'utf8'))), null, 2)); }
  catch (e) { console.error(`Audit stopped: ${(e as Error).message}`); process.exitCode = 1; }
}
