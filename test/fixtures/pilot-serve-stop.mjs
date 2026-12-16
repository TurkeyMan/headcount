import { createInterface } from 'node:readline';

if (process.env.HARNESS_FIXTURE_HOME_ONLY !== '1') throw Error('Disposable Serve fixture required');

// Windows child.kill() forcibly terminates Node. Deliver the signal event within
// the owned process so the real CLI shutdown handler runs on both platforms.
const control = createInterface({ input: process.stdin });
control.once('line', line => {
  control.close();
  if (line === 'stop') process.emit('SIGTERM');
});
