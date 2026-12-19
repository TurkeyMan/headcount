// Explicit disposable fixture. Product modules load only after an owned process home is set.
import {mkdtempSync,rmSync,readFileSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,basename,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {IncomingMessage,ServerResponse} from 'node:http';
export async function createRolesConfigurationFixture(){
 const root=mkdtempSync(join(tmpdir(),'t248-')),source=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
 process.env.HARNESS_HOME=root;process.env.T145_BACKEND_ROOT=source;process.env.T145_OLD_TRANSPORT_ROOT=source;
 const [{Harness},{DB},{CompanyContext},{startWeb},{startRoleCreateBackend}]=await Promise.all([
  import('../../src/harness.ts'),import('../../src/db.ts'),import('../../src/company.ts'),import('./web-authenticated.ts'),import(new URL('../t145-backend.mjs',import.meta.url).href)]);
 const ordinary=new Harness(new DB(new CompanyContext(join(root,'ordinary'),'t248-ordinary')));
 ordinary.definePosition({slug:'principal',title:'Principal',can_manage:true});ordinary.hire({handle:'operator',name:'T248 fixture operator',kind:'human',position:'principal'});
 ordinary.defineAccount({name:'first',provider:'claude',kind:'default'});
 ordinary.definePosition({slug:'coder',title:'Coder',description:'Original responsibilities',reports_to:'principal'});
 let web!:ReturnType<typeof startWeb>;await new Promise<void>(onListening=>{web=startWeb(ordinary,{me:'operator',port:0,onListening});});
 const scoped=await startRoleCreateBackend();
 for(const company of scoped.companies){scoped.homes.get(company.id).definePosition({slug:'new',title:company.name+' literal new role',account:'first',model:'claude-sonnet-5-5'});scoped.grant(company.id,'role-editor','new');scoped.grant(company.id,'role-runtime','new');}
 const assets=join(source,'src/web'),allowed=new Set(readdirSync(assets).filter(f=>/^[\w.-]+\.(js|css)$/.test(f)));
 scoped.setFallback(async(req:IncomingMessage,res:ServerResponse)=>{
  const url=new URL(req.url||'/',scoped.url);
  if(url.pathname==='/api/auth/me'&&req.method==='GET'){
   res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({id:1}));return true;
  }
  if(url.pathname==='/'){
   const html=readFileSync(join(assets,'index.html'),'utf8'),at=html.lastIndexOf('void startCompanies().then('),end=html.indexOf('</script>',at);
   if(at<0||end<0)throw Error('Current ordinary startup boundary missing');
   const bootstrap=`
const request=async({method,path,body,signal})=>{const response=await fetch(path,{method,signal,headers:{'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});const value=await response.json();if(!response.ok)throw Error(value.error||'Unavailable');return value;};
const options={createRoleHint:true,companies:${JSON.stringify(scoped.companies)},request,read:(company,path,signal)=>request({method:'GET',path:'/api/companies/'+company+'/management/'+path,signal}),readPaths:['state','positions','accounts','role-editor/same-role','role-runtime/same-role','role-editor/new','role-runtime/new','role-account-model/same-role?account=second'],onOutcome(){},onError(error){window.fixtureErrors??=[];window.fixtureErrors.push(error.message);}};
window.t248={binding:null,rebind(hint=true){options.createRoleHint=hint;this.binding=configureCompanyManagement(options);this.binding.context.select('openwatt');},clear(){setInjectedContext(null);}};
if(!location.hash)history.replaceState(null,'','#/roles/same-role');window.t248.rebind();`;
   res.writeHead(200,{'content-type':'text/html'});res.end(html.slice(0,at)+bootstrap+'\n'+html.slice(end));return true;
  }
  const file=url.pathname.startsWith('/assets/')?url.pathname.slice(8):'';
  if(allowed.has(file)){res.writeHead(200,{'content-type':file.endsWith('.css')?'text/css':'text/javascript'});res.end(readFileSync(join(assets,file)));return true;}
  return false;
 });
 return {ordinary,scoped,root,url:web.url,scopedUrl:scoped.url,async close(){
  await scoped.close();await web.close();ordinary.db.raw.close();
  if(dirname(root)!==resolve(tmpdir())||!basename(root).startsWith('t248-'))throw Error('Owned fixture cleanup boundary mismatch');
  rmSync(root,{recursive:true,force:true});
 }};
}
