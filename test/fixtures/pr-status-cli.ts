// Only the parent finite test may enter the real CLI with this owned synthetic home.
import {readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {Server} from 'node:http';
import {isOwnedFixtureHome} from './owned-temp.ts';
if(process.argv.includes('--serve')){
 const home=process.env.HARNESS_HOME;
 if(!home||!isOwnedFixtureHome(home,tmpdir(),'t250-cli-')||readFileSync(join(home,'.t250-owned'),'utf8')!==resolve(home))throw Error('Owned CLI fixture required');
 if(process.env.HARNESS_FIXTURE_HOME_ONLY!=='1')throw Error('Fixture guard required before imports');
 const port=Number(process.env.T250_CLI_PORT);if(port!==0)throw Error('Fixture requires an OS-assigned port');
 globalThis.fetch=async()=>{throw Error('Outbound fetch forbidden in CLI fixture');};
 const event=(event:string,detail:object={})=>console.log('T269 '+JSON.stringify({event,pid:process.pid,at:process.hrtime.bigint().toString(),...detail}));
 const listen=Server.prototype.listen;
 let release:(()=>void)|undefined;
 // Fixture-only interception: hold the real bind until the parent observes the early banner.
 Server.prototype.listen=function(this:Server,...args:any[]){
  if(args[0]!==0||args[1]!=='127.0.0.1')throw Error('Only owned loopback ephemeral listeners allowed');
  this.once('listening',()=>event('listening',{address:this.address(),listening:this.listening}));
  this.once('error',(error:NodeJS.ErrnoException)=>event('bind-error',{code:error.code,message:error.message}));
  event('listen-requested',{listening:this.listening});
  release=()=>{release=undefined;event('bind-released');Reflect.apply(listen,this,args);};
  return this;
 } as typeof listen;
 process.argv=[process.execPath,resolve(import.meta.dirname,'../../src/cli.ts'),'web','--as','operator','--port',String(port)];
 let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',data=>{
  input+=data;let end:number;
  while((end=input.indexOf('\n'))>=0){const command=input.slice(0,end).trim();input=input.slice(end+1);
   if(command==='release-bind')release?.();else if(command==='stop')process.emit('SIGINT');
  }
 });
 await import('../../src/cli.ts');
}
