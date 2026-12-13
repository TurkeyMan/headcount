// JSON inputs only. No DB constructor or application path.
import { readFileSync } from 'node:fs';
import { planBootstrap, renderBootstrapPlan } from '../src/company-bootstrap.ts';
const args = process.argv.slice(2);
if (args.length !== 3 || args.some(a => a.startsWith('--'))) {
  console.error('Usage: node tools/plan-company-bootstrap.ts manifest.json snapshots.json authorized-origins.json');
  process.exitCode = 1;
} else {
  try {
    const [manifest, snapshots, origins] = args.map(path => JSON.parse(readFileSync(path, 'utf8')));
    process.stdout.write(renderBootstrapPlan(planBootstrap(manifest, snapshots, origins)));
  } catch (error) { console.error(String(error)); process.exitCode = 1; }
}
