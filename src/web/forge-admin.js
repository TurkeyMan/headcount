
function el(host, tag, text) {
  const node = host.ownerDocument.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function label(host, text, control) {
  const field = el(host, 'label', text);
  control.setAttribute('aria-label', text);
  field.append(control);
  return field;
}

function input(host, value = '', numeric = false) {
  const field = el(host, 'input');
  field.value = value;
  field.required = true;
  if (numeric) field.inputMode = 'numeric';
  return field;
}

function button(host, text, action) {
  const control = el(host, 'button', text);
  control.type = 'button';
  control.addEventListener('click', action);
  return control;
}

function option(host, value, text) {
  const node = el(host, 'option', text);
  node.value = value;
  return node;
}

function accountName(account) {
  return 'GitHub installation ' + account.installation_id;
}

// Each panel uses the normal company-qualified readers and the existing write journal.
async function mount({host, read, write, current}, title, render) {
  host.hidden = true;
  host.classList.add('project-editor');
  const heading = el(host, 'h2', title);
  const status = el(host, 'p');
  status.setAttribute('role', 'status');
  const editor = el(host, 'div');
  host.replaceChildren(heading, status, editor);
  let writing = false;
  async function save(name, args) {
    if (!current() || writing) return;
    writing = true;
    editor.inert = true;
    status.textContent = 'Saving…';
    try {
      await write(name, args);
      if (!current()) return;
      status.textContent = 'Saved.';
      try {
        await refresh();
      } catch {
        status.textContent = 'Saved. Reopen this view to refresh.';
        return;
      }
    } catch (error) {
      if (current()) status.textContent = error.message;
      if (error.code === 'OUTCOME_UNKNOWN') return;
    } finally {
      writing = false;
    }
    editor.inert = false;
  }
  async function refresh() {
    const data = await read();
    if (!current()) return;
    host.hidden = false;
    editor.replaceChildren();
    render(editor, data, save, refresh);
  }
  try {
    await refresh();
  } catch {
    // The projected route is available only to a primary-company manager.
  }
}

export function mountForgeAccounts(options) {
  return mount(options, 'Forge accounts', (host, {accounts,can_connect}, save, refresh) => {
    const chooser = el(host, 'select');
    chooser.append(option(host, '', 'Add an account'));
    for (const account of accounts) chooser.append(option(host, String(account.id), accountName(account) + ' · ' + account.state));
    const editor = el(host, 'div');
    host.append(label(host, 'Forge account', chooser), editor);
    function edit() {
      const account = accounts.find(row => String(row.id) === chooser.value);
      editor.replaceChildren();
      if (account) editor.append(el(host, 'p', [account.state, account.detail].filter(Boolean).join(' · ')));
      if (can_connect) {
        const ceremony = el(host, 'div');
        editor.append(ceremony);
        connectGitHub(ceremony, options, account, refresh);
      } else if (!account?.verified) {
        stagedAccountForm(editor, account, save);
      }
      if (account && account.state !== 'disconnected') editor.append(button(host, 'Disconnect account', () => {
        if (host.ownerDocument.defaultView.confirm('Disconnect this forge account?')) {
          void save('forge_connection_clear', {account_id: account.id, expected_generation: account.generation});
        }
      }));
    }
    chooser.addEventListener('change', edit);
    edit();
  });
}

function connectGitHub(host, options, account, refresh) {
  const status = el(host, 'p');
  status.setAttribute('role', 'status');
  const active = () => options.current() && host.isConnected;
  const installation = input(host, account?.installation_id, true);
  installation.required = false;
  installation.pattern = '[1-9][0-9]{0,18}';
  const begin = button(host, account ? 'Reconnect GitHub' : 'Connect GitHub', async () => {
    if (!installation.reportValidity()) return;
    const installation_id = installation.value;
    begin.disabled = true;
    installation.disabled = true;
    status.textContent = 'Starting GitHub authorization…';
    try {
      const {url, attempt} = await options.connect('begin', {
        ...(account ? {account_id: account.id} : {}), expected_generation: account?.generation ?? 0,
        ...(installation_id ? {installation_id} : {}),
      });
      if (!active()) return;
      const authorize = el(host, 'a', 'Authorize on GitHub');
      authorize.href = url;
      authorize.target = '_blank';
      authorize.rel = 'noopener noreferrer';
      const check = button(host, 'Check authorization', async () => {
        check.disabled = true;
        try {
          const {state} = await options.connect('finish', {attempt});
          if (!active()) return;
          if (state === 'connected') {
            try { await refresh(); } catch { status.textContent = 'Connected. Reopen Company settings to refresh.'; }
          } else if (state === 'pending') {
            status.textContent = 'Complete GitHub authorization, then check again.';
            check.disabled = false;
          } else {
            status.textContent = 'Authorization expired or was denied. Start again to reconnect.';
            authorize.remove();
            check.remove();
            begin.disabled = false;
            installation.disabled = false;
          }
        } catch (error) {
          if (active()) {
            status.textContent = error.message;
            check.disabled = error.code === 'OUTCOME_UNKNOWN';
          }
        }
      });
      status.textContent = 'Authorize the read-only GitHub App and return here to check the connection.';
      host.append(authorize, check);
    } catch (error) {
      if (active()) {
        status.textContent = error.message;
        begin.disabled = error.code === 'OUTCOME_UNKNOWN';
        installation.disabled = begin.disabled;
      }
    }
  });
  host.append(label(host, 'GitHub installation ID (optional)', installation), begin, status);
}

function stagedAccountForm(host, account, save) {
  const form = el(host, 'form');
  const installation = input(host, account?.installation_id, true);
  const alias = input(host);
  alias.autocomplete = 'off';
  form.append(label(host, 'GitHub App installation ID', installation), label(host, 'Operator enrollment alias', alias));
  const inventory = el(host, 'fieldset');
  inventory.append(el(host, 'legend', 'Approved repositories'));
  const rows = new Set();
  function addRepository(repo = {}) {
    const row = el(host, 'div');
    const fields = {name: input(host, repo.name), id: input(host, repo.id, true), base: input(host, repo.base ?? 'main')};
    rows.add(fields);
    row.append(label(host, 'Repository owner/name', fields.name), label(host, 'GitHub repository ID', fields.id),
      label(host, 'Default base branch', fields.base), button(host, 'Remove from inventory', () => {
        rows.delete(fields);
        row.remove();
      }));
    inventory.append(row);
  }
  for (const repo of account?.repositories ?? [{}]) addRepository(repo);
  const submit = el(host, 'button', account ? 'Stage reconnect' : 'Stage account');
  submit.type = 'submit';
  form.append(inventory, button(host, 'Add approved repository', () => addRepository()), submit);
  form.addEventListener('submit', event => {
    event.preventDefault();
    void save('forge_account_stage', {
      ...(account ? {account_id: account.id} : {}),
      expected_generation: account?.generation ?? 0,
      installation_id: installation.value.trim(),
      enrollment_alias: alias.value.trim(),
      repositories: [...rows].map(({name, id, base}) => ({name: name.value.trim(), id: id.value.trim(), base: base.value.trim()})),
    });
  });
  host.append(form);
}

export function mountProjectForge({slug, ...options}) {
  return mount(options, 'Forge repositories', (host, {accounts, repositories}, save) => {
    if (repositories.length) {
      const list = el(host, 'ul');
      for (const repo of repositories) {
        const account = accounts.find(row => row.id === repo.account_id);
        const item = el(host, 'li', repo.name + ' · ' + repo.base + ' · ' + accountName(account) + ' ');
        item.append(button(host, 'Unlink', () => {
          void save('forge_project_repository_set', {project: slug, account_id: repo.account_id, repository_id: repo.repo_id, base: null});
        }));
        list.append(item);
      }
      host.append(list);
    }
    if (!accounts.length) {
      host.append(el(host, 'p', 'Add a forge account in Company settings to link repositories.'));
      return;
    }
    const form = el(host, 'form');
    const chooser = el(host, 'select');
    for (const account of accounts) chooser.append(option(host, String(account.id), accountName(account) + ' · ' + account.state));
    const repo = el(host, 'select');
    const base = input(host);
    const submit = el(host, 'button', 'Save repository link');
    submit.type = 'submit';
    function chooseRepository() {
      const account = accounts.find(row => String(row.id) === chooser.value);
      const choice = account.repositories.find(row => row.id === repo.value);
      const linked = repositories.find(row => row.account_id === account.id && row.repo_id === repo.value);
      base.value = linked?.base ?? choice?.base ?? '';
      submit.disabled = !choice;
    }
    function chooseAccount() {
      const account = accounts.find(row => String(row.id) === chooser.value);
      repo.replaceChildren(...account.repositories.map(row => option(host, row.id, row.name)));
      chooseRepository();
    }
    chooser.addEventListener('change', chooseAccount);
    repo.addEventListener('change', chooseRepository);
    chooseAccount();
    form.append(label(host, 'Forge account', chooser), label(host, 'Repository', repo), label(host, 'Base branch', base), submit);
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (repo.value) void save('forge_project_repository_set', {
        project: slug, account_id: Number(chooser.value), repository_id: repo.value, base: base.value.trim(),
      });
    });
    host.append(form);
  });
}
