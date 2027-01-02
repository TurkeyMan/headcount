"""Does the Linux server survive the first release and the way back from it, as its administrator does them in the app?
usage, in Debian only: python3 -I linuxback.py <zip of the CI archive of the running build> <zip of the new one> <folder for scratch> <signins|name|github|fetches> [the program of the release out now]
The service that is installed is the running build and stays so, as on the real server. The server is public. Nothing here is real data; nothing leaves the machine.
signins: update, sign in again, go back, update again: who is still signed in, what is still there, whether agents stay paused, and what was copied.
github: only the update, found on GitHub and fetched from there, as the app's Look again and Install do it.
fetches: the new archive from a file, and then from it the release that is out now, by its version, fetched from GitHub.
next: from a version that has server IDs already to the one after it, with another company added there, and back.
name: the same with server_name in the settings, which the running build does not know.
The archive is handed to the server as a file, not fetched from GitHub. No password, session or token is ever printed."""
from pathlib import Path
import sys, os
exec((Path(__file__).parent/'apart.py').read_text())
import sqlite3, subprocess, socket, tempfile, time, io, zipfile, tarfile, hashlib, json, urllib.request, urllib.error, signal, secrets
assert subprocess.Popen.apart
OLD='ce455673434d4ee46a635cc7d3ab944c1b47e0ac69c50462c845090442d37eb0'
oldzip,newzip,scratch,part=sys.argv[1:5]
t0=time.monotonic();good=[]
def say(*a):print('%4.0f'%(time.monotonic()-t0),*a,flush=True)
def check(what,true,more=''):good.append(bool(true));say('ok  ' if true else 'BAD ',what,'' if true else more)
def digest(data):return hashlib.sha256(data).hexdigest()
def unpack(zipped):
    with zipfile.ZipFile(zipped) as z:
        name,=[n for n in z.namelist() if n.endswith('-linux-x64.tar.gz')];data=z.read(name)
        sums=[z.read(n).decode().split()[0] for n in z.namelist() if n.endswith('.sha256')]
    assert sums in ([],[digest(data)]),'the archive is not the one its checksum names'
    with tarfile.open(fileobj=io.BytesIO(data),mode='r:gz') as t:binary=t.extractfile('headcount/headcount').read()
    return name.removeprefix('headcount-').removesuffix('-linux-x64.tar.gz'),data,binary
oldversion,oldarchive,oldexe=unpack(oldzip);newversion,archive,newexe=unpack(newzip);NEW=digest(newexe)
if part=='next':OLD=digest(oldexe)
assert digest(oldexe)==OLD and NEW!=OLD
class Done(Exception):pass
say('from',oldversion,OLD[:12],'to',newversion,NEW[:12])
def until(f,limit):
    end=time.monotonic()+limit
    while time.monotonic()<end:
        if f():return True
        time.sleep(.25)
    return False
with tempfile.TemporaryDirectory(dir=scratch,prefix='hc-back-') as d:
    root=Path(d);inst=root/'install';inst.mkdir();home=root/'data';exe=inst/'headcount';log=root/'log';conf=inst/'headcount.conf'
    exe.write_bytes(oldexe);exe.chmod(0o700)
    with socket.socket() as s:s.bind(('127.0.0.1',0));port=s.getsockname()[1]
    clients=root/'clients';clients.mkdir()
    for name,script in {
        'claude':"""#!/usr/bin/python3 -I
import json,sys
for line in sys.stdin:
    r=json.loads(line)
    if r.get('type')!='control_request':sys.exit(1)
    ans={'account':{'tokenSource':'none'}} if r['request']['subtype']=='initialize' else {}
    print(json.dumps(dict(type='control_response',response=dict(subtype='success',request_id=r['request_id'],response=ans))),flush=True)
""",
        'codex':'#!/usr/bin/python3 -I\n'+(Path(__file__).parent/'standin/codexstandin.py').read_text(),
        'agy':'#!/bin/sh\necho "Please sign in" >&2\nexit 1\n'}.items():
        (clients/name).write_text(script);(clients/name).chmod(0o700)
    SETTINGS=f'serve_home = {home}\nport = {port}\ncodex_bin = {clients}/codex\nagy_bin = {clients}/agy\n'
    HOST='probe.invalid';PUBLIC=f'public_origin = https://{HOST}\nallowed_origins = https://{HOST}\n'
    conf.write_text(SETTINGS)
    env={'PATH':str(clients)+':/usr/bin:/bin','TMPDIR':d,'LANG':'C.UTF-8'}
    public=False;token=None;PASSWORD=secrets.token_hex(16)
    def raw(path,auth,body=None):
        h={'Host':HOST if public else f'127.0.0.1:{port}','Content-Type':'application/json'}
        if auth:h['Authorization']='Bearer '+auth
        if isinstance(body,bytes):h.update({'Content-Type':'application/octet-stream','X-Headcount-Sha256':digest(body)})
        elif body is not None:body=json.dumps(body).encode()
        try:
            with urllib.request.urlopen(urllib.request.Request(f'http://127.0.0.1:{port}'+path,body,h),timeout=20) as r:return r.status,json.load(r)
        except urllib.error.HTTPError as e:
            said=e.read()
            try:return e.code,json.loads(said)
            except ValueError:return e.code,said.decode(errors='replace')
        except OSError as e:return 0,type(e).__name__
    gate=ApartGate(raw,'the server',lambda:token,patience=30)
    def ask(path,body=None):gate.before(path,token);return raw(path,token,body)
    def signin():
        global token
        code,said=raw('/api/auth/login',None,dict(login='ada',password=PASSWORD,mode='token',remember=True))
        if code==200:token=said['token']
        return code
    def state():return dict(l.split('=',1) for l in (inst/'service.state').read_text().splitlines())
    def runs():
        "The hash of the server that the service runs, when it answers."
        try:
            for child in Path(f'/proc/{p.pid}/task/{p.pid}/children').read_text().split():
                proc=Path('/proc')/child/'exe'
                if '/versions/' in str(proc.resolve()) and proc.resolve().name=='headcount':
                    with socket.create_connection(('127.0.0.1',port),timeout=.3):return digest(proc.read_bytes())
        except OSError:pass
    def begin():
        global p;gate.started()
        p=subprocess.Popen([exe,'service','--log',str(log)],cwd=d,env=env,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,start_new_session=True)
    def end():
        if p.poll() is None:p.terminate()
        try:p.wait(40)
        except subprocess.TimeoutExpired:os.killpg(p.pid,signal.SIGKILL);p.wait()
        gate.ended(p)
    def settled(slot,hash_):
        def done():
            s=state();return s['good']==str(slot) and s['trying']=='0' and not (inst/'service.next').exists() and runs()==hash_
        return until(done,110)
    def restart():
        "What the button in the app asks for. The new server counts from now."
        pid=Path(f'/proc/{p.pid}/task/{p.pid}/children').read_text().split()
        code=ask('/api/serve/restart',dict(dry_run=False))[0];gate.started()
        gone=until(lambda:not set(pid)&set(Path(f'/proc/{p.pid}/task/{p.pid}/children').read_text().split()),40)
        return code==200 and gone
    def database():return home/'company'/'harness.db'
    def count(db,sql):
        c=sqlite3.connect(Path(db).as_uri()+'?mode=ro',uri=True)
        try:return c.execute(sql).fetchone()[0]
        finally:c.close()
    def paused():
        code,said=ask('/api/serve/status')
        return code==200 and bool(said['paused']) and said['running']==0 and count(database(),'select count(*) from host_hold where singleton=1')==1 and count(database(),"select count(*) from sessions where status in ('running','queued')")==0
    def tickets():return sorted(r['title'] for r in json.loads(json.dumps(ask('/api/state')[1].get('tickets') or []))) or count(database(),'select count(*) from tickets')
    def add(title):return ask('/api/tool/ticket_create',dict(title=title))[0]
    def titles():
        c=sqlite3.connect(database().as_uri()+'?mode=ro',uri=True)
        try:return [r[0] for r in c.execute('select title from tickets order by id')]
        finally:c.close()
    def sound():return {f.name:count(f,'pragma integrity_check') for f in (home/'auth.db',database())}
    def install(data=archive):
        code,said=ask('/api/serve/update/upload',data)
        return code==200 and until(lambda:(inst/'service.next').exists(),30),(code,said if code!=200 else '')
    def back():code,said=ask('/api/serve/update/back',{});return code==200 and (inst/'service.next').exists(),(code,said if code!=200 else '')
    def backups():return sorted((home/'update-backups').glob('update-*')) if (home/'update-backups').exists() else []
    p=None
    try:
        begin();assert until(lambda:runs()==OLD,40),'the running build did not start'
        token=raw('/api/auth/setup',None,dict(company='Acme',name='Ada',username='ada',password=PASSWORD,mode='token',remember=True))[1]['token']
        first=token;check('a company and its manager, made on the running build',ask('/api/auth/me')[0]==200)
        code,made=ask('/api/auth/tokens',dict(label='client',scope='read_write'));access=access_token=made.get('token');check('an access token',code==201,code)
        add('Before');check('the manager pauses the agents in the app',ask('/api/serve/pause',dict(paused=True))[0]==200 and paused())
        end();conf.write_text(SETTINGS+PUBLIC);public=True;begin()
        check('restarted as a public server: same data, still paused, session and access token good',until(lambda:runs()==OLD,40) and paused() and raw('/api/auth/me',access)[0]==200 and titles()==['Before'])
        was=raw('/api/auth/me',token)[1];check('the running build is settled',settled(1,OLD),state())
        if part=='next':
            # From a version that has IDs already to the next, with work there; then another company, a restart of everything, and the way back.
            ask('/api/tool/kb_write',dict(slug='how-we-work',title='How we work',body='Slowly.'));ask('/api/tool/position_define',dict(slug='writer',title='Writer'));add('Second')
            def records(folder=home/'company'):
                "Every table's rows, but for those that the server itself writes as it starts, runs and stops."
                c=sqlite3.connect((folder/'harness.db').as_uri()+'?mode=ro',uri=True)
                try:return {t:sorted(map(repr,c.execute(f'select * from "{t}"'))) for t, in c.execute("select name from sqlite_master where type='table' and name not like 'sqlite_%' and sql not like 'CREATE VIRTUAL%'") if not t.endswith(('_data','_idx','_docsize','_config','_content'))}
                finally:c.close()
            def moved(a,b):return sorted(t for t in a if a[t]!=b.get(t))
            server=was['server']['id'];before=records();say('tables with rows:',len([t for t in before if before[t]]))
            yes,more=install();check('the next version is put in place from a file',yes,more);check('the server restarts',restart());check('the next version answers',until(lambda:runs()==NEW,40),state())
            check('nobody has to sign in again, and it is the same server',raw('/api/auth/me',token)[0]==200 and raw('/api/auth/me',access)[0]==200 and ask('/api/auth/me')[1]['server']['id']==server)
            check('the company is in the folder it was in, and still paused',database().exists() and paused() and not (home/'acme').exists(),sorted(f.name for f in home.iterdir()))
            now=records();say('tables that differ after the update:',moved(before,now));must=('company','staff','tickets','positions','seats','kb_articles','events')
            check('what people wrote is as it was: '+', '.join(t for t in must if t in before),not [t for t in must if t in before and [r for r in before[t] if r not in now.get(t,[])]] and before['tickets']==now['tickets'] and before['staff']==now['staff'],moved(before,now))
            check('the next version is accepted after its trial',settled(2,NEW),state());kept=backups();check('the databases were copied before it first ran, and are whole',len(kept)==1 and all(count(f,'pragma integrity_check')=='ok' for f in kept[0].glob('*.db')))
            check('it says it can take in another',ask('/api/serve/admin',{})[1].get('adds_companies') is True)
            code,b=ask('/api/serve/admin/companies',dict(name='Bolt'));check('another company is added',code==200 and b['id']=='bolt',(code,b))
            listed={c['id']:c['home'] for c in json.loads((home/'companies.json').read_text())['companies']};check('the list names the first where it always was',listed=={'acme':str(home/'company'),'bolt':str(home/'bolt')},listed)
            code,said=ask('/api/company/bolt/tool/ticket_create',dict(title='In Bolt'));check('it works in the new one',code==200,(code,said));later=records();check('and the first has what it had',later['tickets']==before['tickets'] and later['staff']==before['staff'])
            def access(c,what=None,body=None):return ask(f'/api/company/{c}/access'+('/'+what if what else ''),body)
            def told():return sum(n['type']=='access.asked' and not n['read'] for n in ask('/api/company/bolt/inbox')[1])
            def arrived():return count(home/'bolt'/'harness.db','select count(*) from messages where remote_author is not null')
            def open_():return [[a['state'] for a in access(c)[1]['access']] for c in ('acme','bolt')]==[['active']]*2
            code,said=access('acme','ask',{'to':{'company':access('bolt')[1]['company']},'permissions':{'ours':['chat'],'theirs':['chat']},'name':'bolt'});check('the first company asks the other for access',code==200 and said['again'] is False,(code,said))
            lies,=access('bolt')[1]['access'];check('it lies there, with a notice, and gives nothing yet',lies['state']=='asked' and told()==1,(lies['state'],told()))
            code,said=access('bolt','grant',dict(request=lies['request'],terms=lies['terms'],name='acme'));check('granted, it is in use on both sides, and the notice is read',code==200 and open_() and told()==0,(code,told()))
            code,said=ask('/api/company/acme/tool/conv_open',dict(members=['@bolt:'+b['staff_handle']],title='Across',message='One'));check('a message goes across',code==200 and arrived()==1,(code,said,arrived()));chat=said['result'].split()[1] if code==200 else ''
            def both():return sorted(c['id'] for c in ask('/api/companies')[1]['companies'])==['acme','bolt'] and titles()==['Before','Second'] and count(home/'bolt'/'harness.db','select count(*) from tickets')==1 and paused()
            end();begin();check('both are there after the whole service restarts',until(lambda:runs()==NEW,40) and both(),state())
            yes,more=back();check('the app puts the earlier version back in place',yes,more);check('the server restarts',restart());check('the earlier version answers',until(lambda:runs()==OLD,40),state())
            check('it serves both companies with everything in them',both() and arrived()==1);check('it is accepted after its trial',settled(1,OLD),state())
            yes,more=install();check('the next version is put in place once more',yes,more);check('the server restarts',restart());check('it answers',until(lambda:runs()==NEW,40),state())
            check('both companies and the access between them are as they were',both() and open_() and arrived()==1)
            code,said=ask('/api/company/acme/tool/conv_post',dict(conversation=chat,message='Two'));check('and another message goes across, once',code==200 and arrived()==2,(code,said,arrived()))
            check('nobody had to sign in again',raw('/api/auth/me',token)[0]==200 and raw('/api/auth/me',access_token)[0]==200);check('and it is accepted',settled(2,NEW),state());end()
            check('all databases are sound',all(count(f,'pragma integrity_check')=='ok' for f in (home/'auth.db',database(),home/'bolt'/'harness.db',home/'pairs.db')));raise Done
        if part=='github':
            code,said=ask('/api/serve/update/check',{});check('asked to look again, it starts',code==200,(code,said))
            until(lambda:not ask('/api/serve/update')[1].get('doing'),40);said=ask('/api/serve/update')[1];new=said.get('latest') or {}
            check('it finds the version on GitHub and calls it newer',new.get('version')==newversion and new.get('newer') is True,said)
            code,said=ask('/api/serve/update/install',dict(version=newversion));check('asked to install it, it starts',code==200,(code,said))
            check('it fetches it, checks it and puts it in place',until(lambda:(inst/'service.next').exists(),90) and digest((inst/'versions/2/headcount').read_bytes())==NEW,ask('/api/serve/update')[1])
        else:yes,more=install();check('the new archive is put in place from the app',yes,more)
        check('and the server restarts when asked',restart())
        check('the new server answers',until(lambda:runs()==NEW,40),state())
        check('the session and the access token from before have ended',raw('/api/auth/me',first)[0]==401 and raw('/api/auth/me',access)[0]==401,(raw('/api/auth/me',first)[0],raw('/api/auth/me',access)[0]))
        check('a wrong password is refused, the right one signs in',raw('/api/auth/login',None,dict(login='ada',password='not it',mode='token'))[0]==401 and signin()==200)
        check('agents are still paused and none ran',paused());me=ask('/api/auth/me')[1];server=me['server']['id']
        check('the same person, still administrator, with the same work',me['username']=='ada' and me['is_server_admin'] and titles()==['Before'],titles())
        kept=backups();names=sorted(f.name for f in kept[0].iterdir()) if kept else []
        dbs=[f for f in kept[0].iterdir() if f.suffix=='.db'] if kept else []
        check('before it first ran, the databases were copied and the copies are whole',len(kept)==1 and len(dbs)==2 and all(count(f,'pragma integrity_check')=='ok' for f in dbs),names)
        company=[f for f in dbs if f.name!='auth.db'];check('the copies hold the company, its pause and its people',company and count(company[0],'select count(*) from tickets')==1 and count(company[0],'select count(*) from host_hold where singleton=1')==1 and count(kept[0]/'auth.db','select count(*) from users')==1,names)
        code,made=ask('/api/auth/tokens',dict(label='client again',scope='read_write'));access=made.get('token');check('a new access token',code==201 and raw('/api/auth/me',access)[0]==200,code)
        add('On the new version');check('the new version is accepted after its trial',settled(2,NEW),state())
        if part=='github':
            said=ask('/api/serve/update')[1];check('it says it runs that version, and that nothing newer is out',said['version']==newversion and not (said.get('latest') or {}).get('newer'),said);end();check('both databases are sound',set(sound().values())=={'ok'},sound())
        elif part=='fetches':
            out=sys.argv[5];wanted,OUT=out.split(':')
            code,said=ask('/api/serve/update/check',{});until(lambda:not ask('/api/serve/update')[1].get('doing'),40);said=ask('/api/serve/update')[1]
            check('it finds the release that is out, and does not call it newer',(said.get('latest') or {}).get('version')==wanted and not said['latest']['newer'] and not said['error'],said)
            code,said=ask('/api/serve/update/install',dict(version=wanted));began=time.monotonic()
            there=until(lambda:(inst/'service.next').exists(),90);check('asked for it, it fetches it from GitHub, checks it and puts it in place',there and digest((inst/'versions/1/headcount').read_bytes())==OUT,ask('/api/serve/update')[1]);say('fetched in %.1f s'%(time.monotonic()-began))
            check('the server restarts',restart());check('and runs what it fetched',until(lambda:runs()==OUT,40),state())
            check('sign-ins, pause and work are unharmed',raw('/api/auth/me',token)[0]==200 and raw('/api/auth/me',access)[0]==200 and paused() and titles()==['Before','On the new version'],titles());end();check('both databases are sound',set(sound().values())=={'ok'},sound())
        elif part=='signins':
            yes,more=back();check('the app puts the earlier version back in place',yes,more);check('and the server restarts',restart())
            check('the running build answers again',until(lambda:runs()==OLD,40),state())
            check('the session and access token of the new version are good in it',raw('/api/auth/me',token)[0]==200 and raw('/api/auth/me',access)[0]==200)
            check('the password signs in there',signin()==200);check('still paused, and nothing was lost',paused() and titles()==['Before','On the new version'],titles())
            add('Back on the running build');check('the running build is accepted',settled(1,OLD),state())
            yes,more=install();check('the new archive is put in place once more',yes,more);check('and the server restarts',restart())
            check('the new server answers',until(lambda:runs()==NEW,40),state())
            check('nobody has to sign in a second time, and the server is the same one',raw('/api/auth/me',token)[0]==200 and raw('/api/auth/me',access)[0]==200 and ask('/api/auth/me')[1]['server']['id']==server)
            check('still paused, and nothing was lost',paused() and titles()==['Before','On the new version','Back on the running build'],titles())
            check('the new version is accepted',settled(2,NEW),state());end();check('both databases are sound',set(sound().values())=={'ok'},sound())
        else:
            conf.write_text(SETTINGS+PUBLIC+'server_name = Linux\n');check('with a name in the settings the server restarts',restart() and until(lambda:runs()==NEW,40) and ask('/api/auth/me')[1]['server']['name']=='Linux')
            end();begin();check('so does the whole service, as when the machine starts',until(lambda:runs()==NEW,40),(p.poll(),state()))
            yes,more=back();check('the app puts the earlier version in place',yes,more);ask('/api/serve/restart',dict(dry_run=False));gate.started()
            tried=until(lambda:'server_name' in log.read_text(),40);check('the running build refuses to start with that setting',tried)
            check('after its failed tries the new version serves again by itself',until(lambda:runs()==NEW and state()['trying']=='0' and state()['good']=='2' and not (inst/'service.next').exists(),80),state())
            check('sign-ins, pause and work are unharmed',raw('/api/auth/me',token)[0]==200 and paused() and titles()==['Before','On the new version'],titles());say('state',{k:v for k,v in state().items() if k!='copies'})
            conf.write_text(SETTINGS+PUBLIC);yes,more=back();check('the app no longer offers the version that failed',not yes and more[0]==400,more);yes,more=install(oldarchive);check('without the setting its archive can be put in place as a file',yes,more);restart()
            check('and it runs, with everything there',until(lambda:runs()==OLD,40) and paused() and raw('/api/auth/me',token)[0]==200 and titles()==['Before','On the new version'],state());end();check('both databases are sound',set(sound().values())=={'ok'},sound())
    except Done:pass
    except BaseException:
        if log.exists():print('--- log\n'+'\n'.join(l for l in log.read_text().splitlines()[-25:]))
        raise
    finally:
        if p and p.poll() is None:end()
say(sum(good),'of',len(good),'checks good; scratch left:',root.exists())
sys.exit(not all(good))
