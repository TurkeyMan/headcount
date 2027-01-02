"""Do old addresses open what they named? A real browser, the server as built by CI, and the released page. Linux only, made-up data, nothing leaves the machine.
usage: python -I oldlinks.py <zip of the CI archive> <folder of the web client's src/web> <folder for scratch>"""
from pathlib import Path
import sys, os
exec((Path(__file__).parent/'apart.py').read_text())
import sqlite3, subprocess, socket, tempfile, time, io, zipfile, tarfile, json, urllib.request, urllib.error, secrets
from playwright.sync_api import sync_playwright
assert subprocess.Popen.apart
zipped,web,scratch=sys.argv[1:4]
good=[]
def check(what,true,more=''):good.append(bool(true));print('ok  ' if true else 'BAD ',what,'' if true else more,flush=True)
def until(f,limit):
    end=time.monotonic()+limit
    while time.monotonic()<end:
        if f():return True
        time.sleep(.1)
    return False
with zipfile.ZipFile(zipped) as z:
    name,=[n for n in z.namelist() if n.endswith('-linux-x64.tar.gz')]
    with tarfile.open(fileobj=io.BytesIO(z.read(name)),mode='r:gz') as t:binary=t.extractfile('headcount/headcount').read()
with tempfile.TemporaryDirectory(dir=scratch) as d:
    root=Path(d);inst=root/'install';inst.mkdir();home=root/'data';exe=inst/'headcount';log=root/'log';exe.write_bytes(binary);exe.chmod(0o700)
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
    (inst/'headcount.conf').write_text(f'serve_home = {home}\nport = {port}\nweb_dir = {Path(web).resolve()}\ncodex_bin = {clients}/codex\nagy_bin = {clients}/agy\n')
    at=f'http://127.0.0.1:{port}';token=None;PASSWORD=secrets.token_hex(16)
    def raw(path,auth,body=None):
        h={'Content-Type':'application/json',**({'Authorization':'Bearer '+auth} if auth else {})}
        try:
            with urllib.request.urlopen(urllib.request.Request(at+path,None if body is None else json.dumps(body).encode(),h),timeout=20) as r:return r.status,json.load(r)
        except urllib.error.HTTPError as e:return e.code,e.read().decode(errors='replace')
        except OSError as e:return 0,type(e).__name__
    gate=ApartGate(raw,'the server',lambda:token,patience=30)
    def tool(name,/,**args):
        gate.before('/api/tool/'+name,token);code,said=raw('/api/tool/'+name,token,args)
        assert code==200,(name,code,said);return said
    def up():
        try:
            with socket.create_connection(('127.0.0.1',port),timeout=.3):return True
        except OSError:return False
    gate.started();p=subprocess.Popen([exe,'service','--log',str(log)],cwd=d,env={'PATH':f'{clients}:/usr/bin:/bin','TMPDIR':d,'LANG':'C.UTF-8'},stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,start_new_session=True)
    try:
        assert until(up,40),'the server did not start'
        code,made=raw('/api/auth/setup',None,dict(company='Acme',name='Ada',username='ada',password=PASSWORD,mode='token',remember=True));assert code==200,code
        token=made['token'];gate.before('/api/companies',token);company=raw('/api/companies',token)[1]['companies'][0]['id'];print('company',company)
        tool('position_define',slug='writer',title='Writer');tool('staff_hire',handle='bob',name='Bob',kind='human',position='writer')
        tool('ticket_create',title='Say why a sign-in failed');tool('kb_write',slug='errors',title='How errors are written',body='Say what to do.')
        tool('conv_open',members=['bob'],title='About the form',message='post number 1')
        for i in range(2,31):tool('conv_post',conversation='C-1',message=f'post number {i}')
        post=None
        for f in home.glob('*/harness.db'):
            c=sqlite3.connect(f.as_uri()+'?mode=ro',uri=True);found=c.execute("select id from messages where body='post number 5'").fetchone();c.close();post=found[0] if found else post
        assert post
        old=f'/c/{company}/'
        with sync_playwright() as play:
            browser=play.chromium.launch(channel='chrome');page=browser.new_page();page.set_default_timeout(15000);refused=[]
            page.on('pageerror',lambda e:refused.append(str(e)))
            def go(address):page.goto('about:blank');page.goto(at+address)
            def tabs():return page.locator('.tab .title').all_inner_texts()
            def close():
                while page.locator('.tab button[data-close]').count():page.locator('.tab button[data-close]').first.click()
            def fragment():return page.evaluate('location.hash')
            def where():return page.evaluate('location.pathname+location.search')
            # Somebody who has to sign in first still gets to what the link named.
            go(old+'#/tickets/T-1');page.locator('input[type=password]').wait_for()
            page.get_by_label('Name',exact=True).fill('ada');page.locator('input[type=password]').fill(PASSWORD);page.keyboard.press('Enter')
            page.locator('.workspace').get_by_text('Say why a sign-in failed').first.wait_for()
            check('an old link to a ticket, followed while signed out, opens it after the sign-in',tabs()==['T-1'] and fragment()==f'#/{company}/ticket/T-1' and where()=='/app/',(tabs(),fragment(),where()));close()
            for address,title,says,path in [
                (old+'#/tickets/T-1','T-1','Say why a sign-in failed','ticket/T-1'),(old+'#/kb/errors','How errors are written','Say what to do.','kb/errors'),
                (old+'#/conversations/C-1','About the form','post number 30','chat/C-1'),(old+'#/team/bob/activity','Bob','Bob','chat/@bob'),
                (f'/c/{company}#/tickets/T-1','T-1','Say why a sign-in failed','ticket/T-1'),(old+'?x=1#/tickets/T-1','T-1','Say why a sign-in failed','ticket/T-1'),
                ('/#/tickets/T-1','T-1','Say why a sign-in failed','ticket/T-1'),('/index.html#/kb/errors','How errors are written','Say what to do.','kb/errors')]:
                go(address)
                try:page.locator('.workspace').get_by_text(says).first.wait_for()
                except Exception as e:print(type(e).__name__)
                check('opens what it named: '+address,tabs()==[title] and fragment()==f'#/{company}/{path}' and where()=='/app/',(tabs(),fragment(),where()));close()
            for address in (f'{old}#/conversations/C-1/message/{post}',f'/#/conversations/C-1/message/{post}'):
                go(address)
                try:page.locator('.pointed').wait_for();seen=page.locator('.pointed').inner_text().split()
                except Exception as e:seen=[type(e).__name__]
                check('opens the chat at the post it named: '+address,seen[-3:]==['post','number','5'] and tabs()==['About the form'] and where()=='/app/',(seen,tabs(),where()));close()
            go(old);page.locator('.company-mark').first.wait_for();check('an old address that names nothing opens the company',tabs()==[] and fragment()==f'#/{company}' and where()=='/app/',(tabs(),fragment(),where()))
            go('/');page.locator('.company-mark').first.wait_for();check('so does the plain address',tabs()==[] and where()=='/app/',(tabs(),fragment(),where()))
            go(f'/app/#/{company}/ticket/T-1');page.locator('.workspace').get_by_text('Say why a sign-in failed').first.wait_for();check('an address of the page itself is as it was',tabs()==['T-1'],tabs());close()
            for address in ('/c/elsewhere/#/tickets/T-1','/c/a%26was=%2F/#/tickets/T-1'):
                go(address);page.wait_for_timeout(1500);check('a company that is not here has nothing opened in another: '+address,tabs()==[],(tabs(),fragment()))
            check('the page had no error',not refused,refused);browser.close()
    except BaseException:
        if log.exists():print('--- log\n'+'\n'.join(log.read_text().splitlines()[-20:]))
        raise
    finally:
        p.terminate();p.wait(40);gate.ended(p)
print(sum(good),'of',len(good),'good');sys.exit(not all(good))
