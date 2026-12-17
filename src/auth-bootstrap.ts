import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';

/** The local console never echoes a password, and piped input works in a disposable test. */
export async function readBootstrapPassword(input = process.stdin, output = process.stderr) {
  const terminal = !!input.isTTY;
  const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const reader = createInterface({ input, output: terminal ? muted : undefined, terminal, crlfDelay: Infinity });
  reader.on('SIGINT', () => reader.close());
  const lines = reader[Symbol.asyncIterator]();
  try {
    if (terminal) output.write('Password: ');
    const password = (await lines.next()).value;
    if (terminal) output.write('\n');
    if (typeof password !== 'string') throw new Error('A password must be supplied on standard input.');
    if (terminal) {
      output.write('Confirm password: ');
      const confirmation = (await lines.next()).value;
      output.write('\n');
      if (confirmation !== password) throw new Error('Passwords do not match.');
    }
    return password;
  } finally { reader.close(); muted.end(); }
}
