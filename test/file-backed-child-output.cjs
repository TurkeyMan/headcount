// Optional test-only workaround for Windows sandboxes that deny child pipe handles.
// Usage: node --require ./test/file-backed-child-output.cjs test/finalisation.ts
// Keeps all output files in the system temp directory; production code is unchanged.
const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 't76-child-output-'));
const original = cp.execFileSync;
let n = 0;
cp.execFileSync = function(file, args, options = {}) {
  const out = path.join(root, `${++n}.out`), err = path.join(root, `${n}.err`);
  const stdout = fs.openSync(out, 'w'), stderr = fs.openSync(err, 'w');
  let failure;
  try { original(file, args, { ...options, stdio: ['ignore', stdout, stderr] }); }
  catch (e) { failure = e; }
  finally { fs.closeSync(stdout); fs.closeSync(stderr); }
  const data = fs.readFileSync(out, options.encoding ? { encoding: options.encoding } : undefined);
  if (failure) { failure.stdout = data; failure.stderr = fs.readFileSync(err); throw failure; }
  return data;
};
require('node:module').syncBuiltinESMExports();
