// Only the parent finite test may enter the real CLI with this owned synthetic home.
import {readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {isOwnedFixtureHome} from './owned-temp.ts';
if(process.argv.includes('--serve')){
 const home=process.env.HARNESS_HOME;
 if(!home||!isOwnedFixtureHome(home,tmpdir(),'t250-cli-')||readFileSync(join(home,'.t250-owned'),'utf8')!==resolve(home))throw Error('Owned CLI fixture required');
 if(process.env.HARNESS_FIXTURE_HOME_ONLY!=='1')throw Error('Fixture guard required before imports');
 const port=Number(process.env.T250_CLI_PORT);if(!Number.isSafeInteger(port)||port<1||port>65535)throw Error('Fixture port required');
 globalThis.fetch=async()=>{throw Error('Outbound fetch forbidden in CLI fixture');};
 process.argv=[process.execPath,resolve(import.meta.dirname,'../../src/cli.ts'),'web','--as','operator','--port',String(port)];
 process.stdin.setEncoding('utf8');process.stdin.on('data',data=>{if(String(data).trim()==='stop')process.emit('SIGINT');});
 await import('../../src/cli.ts');
}
