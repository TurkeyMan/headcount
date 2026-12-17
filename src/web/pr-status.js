import { octicon } from './octicons.js';
const names = { unknown:'Status unavailable', draft:'Draft', open:'Open', failed:'CI failed', merged:'Merged', closed:'Closed without merge' };

/** Only safe display fields survive this boundary; a pointer never supplies observation authority. */
export function prLinks(values) {
  const unique = new Map();
  for (const input of Array.isArray(values) ? values : []) {
    if (!input || typeof input.url !== 'string') continue;
    const match = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_][A-Za-z0-9_.-]{0,99})\/pull\/([1-9][0-9]*)\/?$/.exec(input.url);
    if (!match || !Number.isSafeInteger(Number(match[3]))) continue;
    const url = `https://github.com/${match[1]}/${match[2]}/pull/${Number(match[3])}`;
    const state = input.stale === false && Object.hasOwn(names,input.state) ? input.state : 'unknown';
    const age = Number.isSafeInteger(input.age_seconds) && input.age_seconds >= 0 ? input.age_seconds : null;
    const shorthand = typeof input.label === 'string' && /^(?:[A-Za-z0-9][\w.-]*\/)?(?:[A-Za-z0-9][\w.-]*)?#[1-9][0-9]*$/.test(input.label) ? input.label : null;
    unique.set(url.toLowerCase(), { url, number:Number(match[3]), repository:match[1]+'/'+match[2], state, age, shorthand });
  }
  return [...unique.values()];
}

function label(link) {
  const age = link.age === null ? 'not observed' : `observed ${link.age} seconds ago`;
  return `${link.repository} pull request #${link.number}: ${names[link.state]}; ${age}`;
}
function picture(link,doc) {
  const name = link.state === 'merged' ? 'git-merge' : link.state === 'draft' ? 'git-pull-request-draft' : 'git-pull-request';
  const fragment=doc.createDocumentFragment();fragment.append(octicon(name,doc));
  if(link.state==='failed') {const badge=doc.createElement('span');badge.className='pr-failure';badge.append(octicon('x-circle',doc));fragment.append(badge);}
  return fragment;
}
function guard(node,current) {
  const click=event=>{if(!current()){event.preventDefault();event.stopPropagation();}};
  node.addEventListener('click',click);node.addEventListener('auxclick',click);
}
function anchor(link,{doc,current},compact) {
  const a=doc.createElement('a');a.className=(compact?'row-pr ':'pr-choice ')+'pr-'+link.state;
  a.href=link.url;a.target='_blank';a.rel='noopener noreferrer';a.title=label(link);a.setAttribute('aria-label',label(link));
  a.append(picture(link,doc));if(!compact)a.append(doc.createTextNode(`${link.shorthand ?? `${link.repository}#${link.number}`} · ${names[link.state]}`));
  guard(a,current);return a;
}
export function prControl(values,{doc=document,current=()=>true,choose}) {
  const links=prLinks(values);if(!links.length)return null;
  if(links.length===1)return anchor(links[0],{doc,current},true);
  const button=doc.createElement('button');button.type='button';button.className='row-pr pr-unknown';
  button.title=`Choose among ${links.length} declared pull requests`;
  button.setAttribute('aria-label',button.title);button.setAttribute('aria-haspopup','dialog');
  button.append(octicon('git-pull-request',doc));
  const count=doc.createElement('span');count.className='pr-count';count.textContent=String(links.length);button.append(count);
  button.addEventListener('click',event=>{event.preventDefault();event.stopPropagation();if(current())choose(event.currentTarget);});
  return button;
}
export function prChoices(values,{doc=document,current=()=>true}) {
  const list=doc.createElement('div');list.className='pr-choices';
  for(const link of prLinks(values))list.append(anchor(link,{doc,current},false));
  return list;
}
