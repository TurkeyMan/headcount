"""Bounded source cascade checks, not a browser-computed-style or blanket a11y result."""
from pathlib import Path
import re,json,subprocess
root=Path(__file__).resolve().parent.parent
html=(root/'src/web/index.html').read_text(encoding='utf-8');shell=(root/'src/web/shell.css').read_text(encoding='utf-8');current=(root/'src/web/tickets.css').read_text(encoding='utf-8')
old=subprocess.check_output(['git','show','ba8799f94e7fe3fd2e6bd22f0f2f1e738458da5b:src/web/tickets.css'],cwd=root).decode()
def declarations(body):
    return dict((k.strip(),v.strip()) for entry in body.split(';') if ':' in entry for k,v in [entry.split(':',1)])
def roots(text):return [declarations(x) for x in re.findall(r':root\s*\{([^}]+)\}',text)]
def rules(text):
    text=re.sub(r'/\*.*?\*/','',text,flags=re.S)
    return [(selector.strip(),declarations(body)) for selectors,body in re.findall(r'([^{}]+)\{([^{}]+)\}',text) for selector in selectors.split(',')]
def resolve(value,tokens):
    if not value.startswith('var('):return value
    inner=value[4:-1];depth=0;split=None
    for i,c in enumerate(inner):
        if c=='(':depth+=1
        elif c==')':depth-=1
        elif c==',' and depth==0:split=i;break
    key=inner if split is None else inner[:split];fallback='' if split is None else inner[split+1:]
    return resolve(tokens.get(key.strip(),fallback.strip()),tokens)
def prop(css,selectors,key,tokens,inherited=None):
    choices=[]
    for order,(selector,body) in enumerate(rules(html)+rules(css)):
        if selector in selectors and key in body:choices.append((len(re.findall(r'\.[\w-]+|:[\w-]+',selector)),order,body[key]))
    assert choices,(selectors,key)
    result=resolve(max(choices)[2],tokens)
    return inherited if result=='inherit' else result
def lum(color):
    v=[int(color[i:i+2],16)/255 for i in (1,3,5)]
    v=[x/12.92 if x<=.04045 else ((x+.055)/1.055)**2.4 for x in v]
    return sum(a*b for a,b in zip(v,[.2126,.7152,.0722]))
def ratio(a,b):
    x,y=sorted([lum(a),lum(b)]);return (y+.05)/(x+.05)
result=[]
for dark in [False,True]:
    h,s=roots(html),roots(shell);tokens={**h[0],**(h[1] if dark else {}),**s[0],**(s[1] if dark else {})}
    panel=tokens['--panel'];soft=tokens['--soft'];theme='dark' if dark else 'light'
    fg=prop(current,['.tickets-sidebar'],'color',tokens)
    for name,foreground,background in [
      ('primary',fg,panel),
      ('selected muted',tokens['--muted'],prop(current,['.ticket-row.selected'],'background',tokens)),
      ('detail in_progress',prop(current,['.st','.st.in_progress','.ticket-detail .st'],'color',tokens,fg),prop(current,['.st','.st.in_progress','.ticket-detail .st'],'background',tokens)),
      ('list blocked',prop(current,['.st','.st.blocked','.ticket-row .blocked','.ticket-row .st.blocked'],'color',tokens,fg),prop(current,['.st','.st.blocked','.ticket-row .st.blocked'],'background',tokens)),
    ]:
      value=ratio(foreground,background);assert value>=4.5,(theme,name,foreground,background,value);result.append({'theme':theme,'case':name,'fg':foreground,'bg':background,'ratio':value})
    assert prop(current,['.ticket-row:hover'],'background',tokens)==soft
    assert prop(current,['.ticket-detail button'],'background',tokens)==panel
    overrides={**tokens,'--text':'#123456','--surface':'#abcdef','--selected':'#fedcba','--hover':'#112233'}
    assert prop(current,['.tickets-sidebar'],'color',overrides)=='#123456'
    assert prop(current,['.ticket-detail button'],'background',overrides)=='#abcdef'
    assert prop(current,['.ticket-row.selected'],'background',overrides)=='#fedcba'
    assert prop(current,['.ticket-row:hover'],'background',overrides)=='#112233'
    # Prove the previous blocked row collision using the same restricted cascade.
    oldfg=prop(old,['.st','.st.blocked','.ticket-row .blocked'],'color',tokens)
    oldbg=prop(old,['.st','.st.blocked'],'background',tokens);assert ratio(oldfg,oldbg)==1
print(json.dumps({'bounded_source_cascade':result,'customOverridesPreserved':True,'oldBlockedRatio':1,'nativeComputedStyles':'NOT RUN','allStatusesAccessibility':'NOT CLAIMED'},indent=2))
