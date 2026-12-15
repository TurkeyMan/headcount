import {mountPanelResizer} from './panel-resizer.js';
/** Presentation only. Renderers own requests, drafts and company authorization. */
export function createShell({ root, onNavigate = () => {} }) {
  const make = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  const app = make('div', 'client-shell'); app.id = 'app-shell';
  const rail = make('nav', 'client-rail'); rail.setAttribute('aria-label', 'Application');
  const brand = make('span', 'client-brand', 'h.'); brand.title = 'Harness'; rail.append(brand);
  const companyHost = make('div', 'company-slot'); companyHost.id = 'company-slot';
  const projectHost = make('div', 'project-slot'); projectHost.id = 'project-slot';
  const sidebar = make('aside', 'client-sidebar'); sidebar.id = 'side';
  sidebar.setAttribute('aria-label', 'Context');
  const sideHead = make('div', 'sidebar-heading');
  const sideTitle = make('strong', '', 'Team');
  const close = make('button', 'drawer-close', 'Close'); close.type = 'button';
  close.setAttribute('aria-label', 'Close sidebar');
  sideHead.append(sideTitle, close);
  const sidebarHost = make('div', 'context-host'); sidebarHost.id = 'context-sidebar';
  sidebar.append(companyHost, projectHost, sideHead, sidebarHost);
  const work = make('section', 'client-work');
  const toolbar = make('header', 'client-toolbar');
  const toggle = make('button', 'drawer-toggle', 'Team'); toggle.type = 'button';
  toggle.setAttribute('aria-controls', 'side'); toggle.setAttribute('aria-expanded', 'false');
  const titleNode = make('strong', 'client-title', 'Messages');
  const identity = make('span', 'client-identity');
  toolbar.append(toggle, titleNode, identity);
  const paneHost = make('div', 'message-pane-host'); paneHost.id = 'message-pane-host'; paneHost.hidden = true;
  const viewHost = make('div', 'client-view'); viewHost.id = 'view-host';
  work.append(toolbar, paneHost, viewHost);
  const backdrop = make('button', 'drawer-backdrop'); backdrop.type = 'button';
  backdrop.tabIndex = -1; backdrop.setAttribute('aria-label', 'Close sidebar');
  app.append(rail, sidebar, work, backdrop); root.append(app);
  const media = matchMedia('(max-width: 760px)');
  const widthHandle=make('div','panel-resizer sidebar-resizer');
  widthHandle.setAttribute('aria-label','People sidebar width');widthHandle.setAttribute('aria-controls','side');sidebar.append(widthHandle);
  let peopleWidth=null;
  const sidebarResize=mountPanelResizer({handle:widthHandle,container:app,
    bounds:()=>{const max=Math.max(0,Math.min(560,app.clientWidth-(media.matches?56:420)));return {min:Math.min(240,max),max};},
    read:()=>peopleWidth??(app.clientWidth<=1024?280:320),
    write:value=>{peopleWidth=value;app.style.setProperty('--people-sidebar-width',value+'px');}});
  const entries = [
    ['team', 'People', 'Messages'], ['conversations', 'Chats', 'Conversations'],
    ['decisions', 'Attention', 'Attention'], ['tickets', 'Tickets', 'Tickets'], ['kb', 'Find', 'Find'],
    ['inbox', 'Inbox', 'Inbox'], ['settings', 'Server', 'Server configuration'],
    ['stoppages', 'Stopped', 'Stoppages'], ['burn', 'Burn', 'Cost and token burn'], ['projects','Projects','Projects'],
  ];
  const links = new Map(), sidebars = new Map(), routes = new Map();
  const sidebarKey = view => ['accounts','roles','company','projects'].includes(view) ? 'settings' : view;
  const configuration = make('div', 'server-configuration');
  const categories = make('nav', 'configuration-categories'); categories.setAttribute('aria-label', 'Server configuration');
  const categoryLinks = new Map();
  for (const [view, label] of [['settings', 'Settings'], ['accounts', 'Accounts'], ['roles','Roles'], ['company','Company'], ['projects','Projects']]) {
    const link = make('a', 'configuration-category', label); link.href = '#/' + view;
    if(['company','projects'].includes(view))link.hidden=true;
    categories.append(link); categoryLinks.set(view, link);
  }
  const accountList = make('div', 'configuration-accounts'); accountList.hidden = true;
  const roleList = make('div', 'configuration-roles'); roleList.hidden = true;
  const projectsList = make('div', 'configuration-projects'); projectsList.hidden = true;
  configuration.append(categories, accountList, roleList, projectsList); sidebarHost.append(configuration); sidebars.set('settings', configuration);
  for (const [view, label, title] of entries) {
    const link = make('a', 'rail-entry'); link.href = '#/' + view; link.title = title;
    link.hidden=view==='projects'; // Only explicit management binding exposes this entry.
    if (view === 'settings') {
      // Original cog geometry, kept as SVG rather than a platform-dependent glyph.
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', '22'); svg.setAttribute('height', '22');
      svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('focusable', 'false');
      for (let n = 0; n < 8; n++) {
        const tooth = document.createElementNS(svg.namespaceURI, 'rect');
        for (const [key, value] of Object.entries({x:10,y:1,width:4,height:5,rx:1,fill:'currentColor',transform:`rotate(${n*45} 12 12)`})) tooth.setAttribute(key, String(value));
        svg.append(tooth);
      }
      const ring = document.createElementNS(svg.namespaceURI, 'circle');
      for (const [key, value] of Object.entries({cx:12,cy:12,r:6,fill:'none',stroke:'currentColor','stroke-width':3})) ring.setAttribute(key, String(value));
      svg.append(ring); link.append(svg);
    }
    link.append(make('span', '', label));
    const count = make('span', 'badge'); count.hidden = true; link.append(count);
    link.addEventListener('click', e => {
      e.preventDefault(); closeDrawer(false);
      const destination = routes.get(view) || '#/' + view;
      onNavigate({ view, destination });
    });
    rail.append(link); links.set(view, { link, count });
  }
  let current = 'team', disposed = false, contextVisible = true;
  const hasContent = node => {
    if (!node || node.isConnected === false || node.hidden || node.inert || node.getAttribute?.('aria-hidden') === 'true') return false;
    if (node.nodeType === 3) return Boolean(node.textContent.trim());
    if (node.matches?.('a[href],button,input,select,textarea,summary,[role="button"]')) return true;
    return [...(node.childNodes || node.children || [])].some(hasContent);
  };
  function syncSidebar() {
    if (disposed) return;
    const visible = current !== 'roles' || hasContent(companyHost) || hasContent(projectHost) || hasContent(sidebars.get(sidebarKey(current)));
    const moveFocus = !visible && (sidebar.contains(document.activeElement) || document.activeElement === toggle);
    contextVisible = visible;
    app.classList.toggle('people-sidebar',current==='team');
    if(current!=='team'&&document.activeElement===widthHandle){titleNode.tabIndex=-1;titleNode.focus({preventScroll:true});}
    sidebarResize.setEnabled(visible&&current==='team');
    app.classList.toggle('no-context-sidebar', !visible); sidebar.hidden = !visible; toggle.hidden = !visible;
    if (!visible) closeDrawer(false);
    sidebar.inert = !visible || (media.matches && !app.classList.contains('drawer-open'));
    if (moveFocus) { titleNode.tabIndex = -1; titleNode.focus({ preventScroll: true }); }
  }
  function closeDrawer(returnFocus = true) {
    const wasOpen = app.classList.contains('drawer-open');
    app.classList.remove('drawer-open'); toggle.setAttribute('aria-expanded', 'false');
    if (media.matches) sidebar.inert = true;
    if (wasOpen && returnFocus && contextVisible) toggle.focus();
  }
  function openDrawer() {
    if (!contextVisible) return;
    sidebar.inert = false; app.classList.add('drawer-open');
    toggle.setAttribute('aria-expanded', 'true'); close.focus();
  }
  function syncMedia() { closeDrawer(false); syncSidebar(); }
  function keydown(e) {
    if (!app.classList.contains('drawer-open')) return;
    // A body-mounted native dialog owns its own Escape/Tab and focus return.
    if (document.querySelector('dialog[open]')) return;
    // T-289: an inner layer (row menu, wait popover) that handled this Escape keeps the drawer open until the next one.
    if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); closeDrawer(); }
    if (e.key === 'Tab') {
      const controls = [...sidebar.querySelectorAll('a[href],button,input,select,textarea,summary,[tabindex="0"]')]
        .filter(n => !n.disabled && !n.closest('[hidden]') && n.getClientRects().length);
      const first = controls[0], last = controls.at(-1);
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
    }
  }
  toggle.addEventListener('click', () => app.classList.contains('drawer-open') ? closeDrawer() : openDrawer());
  close.addEventListener('click', () => closeDrawer()); backdrop.addEventListener('click', () => closeDrawer());
  sidebar.addEventListener('click', e => { if (e.target.closest('a[href]')) closeDrawer(); });
  document.addEventListener('keydown', keydown); media.addEventListener('change', syncMedia); syncMedia();
  const contentObserver = typeof MutationObserver === 'function' ? new MutationObserver(syncSidebar) : null;
  for (const host of [companyHost, projectHost, sidebarHost]) contentObserver?.observe(host,
    { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['hidden', 'inert', 'aria-hidden'] });
  return {
    sidebarHost, companyHost, projectHost, paneHost, viewHost, identity,
    setViewAvailable(view,available){const entry=links.get(view);if(entry)entry.link.hidden=view==='projects'||!available;if(['company','projects'].includes(view))categoryLinks.get(view).hidden=!available;},
    setConfigurationAccounts(node) {
      if (!disposed) accountList.replaceChildren(node);
    },
    setSidebar(view, node) {
      if (disposed) return;
      if (view === 'roles') { roleList.replaceChildren(node); syncSidebar(); return; }
      if (view === 'projects') { projectsList.replaceChildren(node); syncSidebar(); return; }
      const old = sidebars.get(view);
      if (old !== node) { old?.remove(); sidebars.set(view, node); sidebarHost.append(node); }
      for (const [key, item] of sidebars) item.hidden = key !== sidebarKey(current);
      syncSidebar();
    },
    update({ view = current, title, attentionCount = 0, unreadCount = 0, unreadAlerts = 0, destination }) {
      if (disposed) return;
      current = view;
      const group = sidebarKey(view);
      if (destination) routes.set(group, destination);
      if (view === 'roles' && destination) categoryLinks.get('roles').href = destination;
      accountList.hidden = view !== 'accounts';
      roleList.hidden = view !== 'roles';
      projectsList.hidden = view !== 'projects';
      for (const [key, link] of categoryLinks) {
        if (key === view) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current');
      }
      const heading = { team: 'Team', conversations: 'Conversations', tickets: 'Tickets', kb: 'Find' }[view] || title || view;
      sideTitle.textContent = group === 'settings' ? 'Server configuration' : heading; toggle.textContent = sideTitle.textContent;
      titleNode.textContent = title || heading;
      for (const [key, item] of sidebars) item.hidden = key !== group;
      for (const [key, { link, count }] of links) {
        if (key === group) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current');
        const value = key === 'decisions' ? attentionCount : key === 'inbox' ? unreadCount : 0;
        const label=n=>Number.isInteger(n)&&n>=0?(n>=50?'50+':String(n)):'Unknown';
        count.textContent = label(value); count.hidden = key==='decisions' ? false : value===0;
        link.setAttribute('aria-label', key === 'decisions' ? `Attention: ${label(attentionCount)} open requests, ${label(unreadAlerts)} unread alerts` : link.title + (value===null ? ', Unknown' : value ? `, ${label(value)}` : ''));
      }
      syncSidebar();
    },
    closeDrawer,
    /** Called by approved context adapter before exposing a different company. */
    clearContext() {
      for (const node of sidebars.values()) node.remove();
      sidebars.clear(); routes.clear(); closeDrawer(false);
      accountList.replaceChildren(); roleList.replaceChildren(); projectsList.replaceChildren(); categoryLinks.get('roles').href = '#/roles';
      sidebarHost.append(configuration); sidebars.set('settings', configuration);
      companyHost.replaceChildren();projectHost.replaceChildren();identity.textContent='';
      this.update({view:'none',title:'Select company',attentionCount:null,unreadCount:null,unreadAlerts:null});
    },
    dispose() {
      disposed = true; document.removeEventListener('keydown', keydown);
      sidebarResize.dispose();
      contentObserver?.disconnect();
      media.removeEventListener('change', syncMedia); app.remove();
    },
  };
}
