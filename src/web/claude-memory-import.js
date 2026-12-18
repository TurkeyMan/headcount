// Claude project memory import: a preview table (key, summary, size, status) shared by the Pool session import and the
// Project Settings dialog that imports a Claude project folder's memories without importing a session.
// Everything is built with DOM nodes and text; nothing here assigns HTML.
const STATUS = { new: 'New', update: 'Update', same: 'Already present', skip: 'Skipped' };
const size = n => n < 1000 ? `${n} chars` : `${(n / 1024).toFixed(1)} KB`;

function nodeFor(doc) {
  return (tag, attrs = {}, ...kids) => {
    const n = doc.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) if (v != null && v !== false) n.setAttribute(k, v === true ? '' : v);
    for (const k of kids.flat()) if (k != null && k !== false) n.append(k.nodeType ? k : doc.createTextNode(String(k)));
    return n;
  };
}

/** Keys an import would write: new memories and ones whose body or summary changed. */
export const importableKeys = rows => rows.filter(r => r.status === 'new' || r.status === 'update').map(r => r.key);

/** One-line count such as "3 new, 1 to update, 2 already present". */
export function memoryCounts(rows) {
  const n = s => rows.filter(r => r.status === s).length;
  return [[n('new'), 'new'], [n('update'), 'to update'], [n('same'), 'already present'], [n('skip'), 'skipped']]
    .filter(([c]) => c).map(([c, label]) => `${c} ${label}`).join(', ') || 'no memories';
}

export function memoryPreviewTable(doc, rows) {
  const node = nodeFor(doc);
  const body = node('tbody');
  for (const r of rows) body.append(node('tr', { 'data-memory-file': r.file, 'data-status': r.status },
    node('td', {}, r.key ?? r.file), node('td', {}, r.status === 'skip' ? r.reason : r.summary),
    node('td', { class: 'muted' }, r.status === 'skip' ? '' : size(r.chars)), node('td', {}, STATUS[r.status])));
  return node('table', { class: 'memory-index memory-import-preview' },
    node('thead', {}, node('tr', {}, node('th', {}, 'Key'), node('th', {}, 'Summary'), node('th', {}, 'Size'), node('th', {}, 'Status'))), body);
}

/**
 * Project Settings: pick a Claude account and a project folder with memories, preview, then import into P:<slug>.
 * read(path, body) posts a read-only request; write(path, body) posts the import. Resolves when the dialog closes.
 */
export function openClaudeMemoryImport({ doc = document, slug, projectName, accounts, read, write, onImported }) {
  const node = nodeFor(doc);
  const scope = 'P:' + slug;
  const account = node('select', { 'aria-label': 'Claude account' }, node('option', { value: '' }, 'Choose an account'),
    accounts.map(a => node('option', { value: a.name }, a.name)));
  const folder = node('select', { 'aria-label': 'Claude project folder', disabled: true });
  const preview = node('div', { class: 'memory-import-rows' });
  const notice = node('p', { role: 'status', 'aria-live': 'polite', class: 'muted' });
  const submit = node('button', { type: 'submit', class: 'primary', disabled: true }, 'Import memories');
  const close = node('button', { type: 'button' }, 'Close');
  const form = node('form', {},
    node('label', {}, 'Account', account), node('label', {}, 'Claude project folder', folder), preview, notice,
    node('div', { class: 'actions' }, submit, close));
  const dialog = node('dialog', { class: 'claude-memory-import', 'aria-labelledby': 'claude-memory-import-title' },
    node('h2', { id: 'claude-memory-import-title' }, `Import Claude memories into ${projectName}`),
    node('p', { class: 'muted' }, 'Reads the memory folder Claude Code keeps for a project folder on this Serve and adds its memories to this project. Sessions are not imported.'),
    form);
  let generation = 0, rows = [], busy = false;
  const say = (text, cls = 'muted') => { notice.className = cls; notice.textContent = text; };
  const update = () => { submit.disabled = busy || !importableKeys(rows).length; };

  async function loadFolders() {
    const version = ++generation;
    rows = []; preview.replaceChildren(); folder.replaceChildren(); folder.disabled = true; update();
    if (!account.value) return say('');
    say('Looking for Claude project folders…');
    try {
      const { folders } = await read('claude-memories/folders', { account: account.value, project: slug });
      if (version !== generation) return;
      folder.append(node('option', { value: '' }, folders.length ? 'Choose a folder' : 'No folders with memories'),
        ...folders.map(f => node('option', { value: f.folder },
          `${f.path ? '★ ' + f.path : f.folder} · ${f.count} ${f.count === 1 ? 'memory' : 'memories'}${f.why ? ` (${f.why})` : ''}`)));
      folder.disabled = !folders.length;
      // A single folder matching this project's paths is the likely one.
      const matched = folders.filter(f => f.path);
      if (matched.length === 1) { folder.value = matched[0].folder; void loadPreview(); }
      else say(folders.length ? 'Folders matching this project’s working folders are starred.' : 'This account has no Claude project memories.');
    } catch (e) { if (version === generation) say(e.message, 'err'); }
  }
  async function loadPreview() {
    const version = ++generation;
    rows = []; preview.replaceChildren(); update();
    if (!folder.value) return say('');
    say('Reading memories…');
    try {
      const result = await read('claude-memories/preview', { account: account.value, folder: folder.value, scope });
      if (version !== generation) return;
      rows = result.rows;
      preview.replaceChildren(memoryPreviewTable(doc, rows));
      say(memoryCounts(rows) + '.');
      update();
    } catch (e) { if (version === generation) say(e.message, 'err'); }
  }
  account.addEventListener('change', loadFolders);
  folder.addEventListener('change', loadPreview);
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', e => { if (busy) e.preventDefault(); });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const keys = importableKeys(rows);
    if (busy || !keys.length) return;
    busy = true; ++generation; account.disabled = folder.disabled = close.disabled = true; update();
    say('Importing memories…');
    try {
      const result = await write('claude-memories/import', { account: account.value, folder: folder.value, scope, keys });
      say(`Imported into ${result.scope}: ${result.added.length} added, ${result.updated.length} updated, ${result.unchanged.length} unchanged.`, 'okmsg');
      onImported?.(result);
      rows = rows.map(r => keys.includes(r.key) ? { ...r, status: 'same' } : r);
      preview.replaceChildren(memoryPreviewTable(doc, rows));
    } catch (e) { say(e.message, 'err'); }
    finally { busy = false; account.disabled = close.disabled = false; folder.disabled = !folder.options.length; update(); }
  });
  doc.body.append(dialog);
  dialog.showModal();
  account.focus();
  if (accounts.length === 1) { account.value = accounts[0].name; void loadFolders(); }
  return new Promise(done => dialog.addEventListener('close', () => { dialog.remove(); done(); }, { once: true }));
}
