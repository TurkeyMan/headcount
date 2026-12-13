import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
const root=resolve(import.meta.dirname,'..');
const assets=new Map([['/',['test/message-panes.html','text/html']],['/src/web/message-panes.js',['src/web/message-panes.js','text/javascript']],['/src/web/message-state.js',['src/web/message-state.js','text/javascript']],['/src/web/message-renderer.js',['src/web/message-renderer.js','text/javascript']],['/src/web/message-workspace.js',['src/web/message-workspace.js','text/javascript']],['/src/web/message-panes.css',['src/web/message-panes.css','text/css']]]);
export const server=createServer((req,res)=>{const asset=assets.get(req.url);if(!asset){res.writeHead(404);res.end();return;}res.writeHead(200,{'Content-Type':asset[1]+'; charset=utf-8'});res.end(readFileSync(resolve(root,asset[0])));});
server.listen(Number(process.env.PANE_FIXTURE_PORT||0),'127.0.0.1',()=>console.log('Message pane fixture: http://127.0.0.1:'+server.address().port));
