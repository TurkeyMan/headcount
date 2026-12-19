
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
  if (account.provider === 'github_pat') return account.label ? account.label + ' · @' + account.github_login : 'GitHub @' + account.github_login;
  return 'GitHub installation ' + account.installation_id;
}

// Each panel uses the normal company-qualified readers and the existing write journal.
async function mount({host, read, write, current, onSave}, title, render) {
  host.hidden = true;
  host.classList.add('project-editor');
  const heading = el(host, 'h2', title);
  const status = el(host, 'p');
  status.setAttribute('role', 'status');
  const editor = el(host, 'div');
  host.replaceChildren(heading, status, editor);
  let writing = false;
  async function save(name, args, reload = true) {
    if (!current() || writing) return;
    writing = true;
    editor.inert = true;
    status.textContent = 'Saving…';
    try {
      await write(name, args);
      if (!current()) return;
      status.textContent = 'Saved.';
      try {
        if (reload) await refresh();
        onSave?.();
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
    // The projected route is available only to a manager of this company.
  }
  return { refresh };
}

export function mountForgeAccounts(options) {
  let selected = '';
  const write = (name, args) => name.startsWith('token/')
    ? options.token(name.slice(6), args) : options.write(name, args);
  return mount({...options, write}, 'Forge accounts', (host, {accounts,can_connect,can_use_token,callback_url}, save, refresh) => {
    const chooser = el(host, 'select');
    chooser.append(option(host, '', 'Add an account'));
    for (const account of accounts) chooser.append(option(host, String(account.id), accountName(account) + ' · ' + account.state));
    chooser.value = accounts.some(account => String(account.id) === selected) ? selected : '';
    const editor = el(host, 'div');
    if (accounts.length) host.append(label(host, 'Forge account', chooser));
    host.append(editor);
    function edit() {
      const account = accounts.find(row => String(row.id) === chooser.value);
      const tokenAccount = account?.provider === 'github_pat';
      editor.replaceChildren();
      if (account) editor.append(el(host, 'p', [account.state, account.detail].filter(Boolean).join(' · ')));
      if (tokenAccount && account.state !== 'disconnected') {
        const list = el(host, 'ul');
        for (const repo of account.repositories) list.append(el(host, 'li', repo.name));
        editor.append(account.repositories.length ? list : el(host, 'p', 'No repositories are available to this token.'));
      }
      if (can_use_token && (!account || tokenAccount)) {
        const token = el(host, 'div');
        editor.append(token);
        connectToken(token, options, account, id => { selected = String(id); return refresh(); });
      }
      if (can_connect && !tokenAccount) {
        const ceremony = el(host, 'div');
        editor.append(ceremony);
        connectGitHub(ceremony, options, account, refresh, can_use_token && !account);
      } else if (!can_use_token && !tokenAccount) {
        const unavailable = button(host, account ? 'Reconnect GitHub' : 'Connect GitHub', () => {});
        unavailable.disabled = true;
        editor.append(unavailable, el(host, 'p', callback_url
          ? 'Open Serve as an administrator on the GitHub callback origin to connect.'
          : 'GitHub sign-in is unavailable here.'));
        if (callback_url) editor.append(el(host, 'p', 'GitHub App callback URL'), el(host, 'code', callback_url));
      }
      if (!account || account.state === 'disconnected' || tokenAccount && !can_use_token) return;
      const target = {account_id: account.id, expected_generation: account.generation};
      if (tokenAccount) editor.append(writeAccess(host, account, access => save('token/access', {...target, access})),
        button(host, 'Refresh repositories', () => void save('token/refresh', target)));
      editor.append(button(host, 'Disconnect account', () => {
        if (host.ownerDocument.defaultView.confirm('Disconnect this forge account?')) {
          void save(tokenAccount ? 'token/disconnect' : 'forge_connection_clear', target);
        }
      }));
    }
    chooser.addEventListener('change', () => { selected = chooser.value; edit(); });
    edit();
  });
}

// Agents push branches and change PRs only through an account a human manager opted in here.
function writeAccess(host, account, save) {
  const form = el(host, 'form');
  const access = el(host, 'select');
  access.append(option(host, 'read_only', 'Read-only: observe PRs, comments and checks'),
    option(host, 'read_write', 'Read and write: agents push branches and change PRs'));
  access.value = account.access ?? 'read_only';
  const submit = el(host, 'button', 'Save write access');
  submit.type = 'submit';
  form.append(label(host, 'Write access', access),
    el(host, 'p', 'Read and write needs a token with Contents and Pull requests: Read and write. GitHub issue writes also need Issues: Read and write. Pushes never reach the base branch.'), submit);
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (access.value !== account.access) void save(access.value);
  });
  return form;
}

function connectToken(host, options, account, connected) {
  const open = button(host, account ? 'Replace GitHub token' : 'Connect GitHub', () => {
    open.hidden = true;
    form.hidden = false;
    secret.focus();
  });
  const form = el(host, 'form');
  form.hidden = true;
  const secret = input(host);
  secret.type = 'password';
  secret.autocomplete = 'off';
  secret.maxLength = 512;
  const name = input(host, account?.label ?? '');
  name.required = false;
  name.maxLength = 80;
  const guide = el(host, 'a', 'Create a fine-grained token on GitHub');
  guide.href = 'https://github.com/settings/personal-access-tokens/new';
  guide.target = '_blank';
  guide.rel = 'noopener noreferrer';
  const submit = el(host, 'button', 'Connect with token');
  submit.type = 'submit';
  const cancel = button(host, 'Cancel', () => { secret.value = ''; form.hidden = true; open.hidden = false; open.focus(); });
  const status = el(host, 'p');
  status.setAttribute('role', 'status');
  form.append(guide, el(host, 'p', 'Select the repositories you want to link. Grant read access to Contents, Pull requests, Checks, and Metadata. ' +
    'For agent pushes and PR changes, grant Contents and Pull requests: Read and write. For issue sync and comments, grant Issues: Read and write.'),
    label(host, 'GitHub personal access token', secret), label(host, 'Account label (optional)', name), submit, cancel, status);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const args = {token: secret.value.trim(), label: name.value.trim(),
      ...(account ? {account_id: account.id, expected_generation: account.generation} : {})};
    secret.value = '';
    form.inert = true;
    status.textContent = 'Verifying on GitHub…';
    try {
      const {connection} = await options.token('connect', args);
      if (options.current() && host.isConnected) {
        try { await connected(connection.id); } catch { status.textContent = 'Connected. Reopen Company Settings to refresh.'; }
      }
    } catch (error) {
      status.textContent = error.message;
    } finally {
      form.inert = false;
    }
  });
  host.append(open, form);
}

function connectGitHub(host, options, account, refresh, alongsideToken) {
  const status = el(host, 'p');
  status.setAttribute('role', 'status');
  const active = () => options.current() && host.isConnected;
  const installation = input(host, account?.installation_id, true);
  installation.required = false;
  installation.pattern = '[1-9][0-9]{0,18}';
  const begin = button(host, account ? 'Reconnect GitHub' : alongsideToken ? 'Connect GitHub App' : 'Connect GitHub', async () => {
    if (!installation.reportValidity()) return;
    const installation_id = installation.value;
    begin.disabled = true;
    installation.disabled = true;
    status.textContent = 'Starting GitHub authorization…';
    const popup = host.ownerDocument.defaultView.open('about:blank', '_blank');
    if (popup) popup.opener = null;
    try {
      const {url, attempt} = await options.connect('begin', {
        ...(account ? {account_id: account.id} : {}), expected_generation: account?.generation ?? 0,
        ...(installation_id ? {installation_id} : {}),
      });
      if (!active()) {
        popup?.close();
        return;
      }
      if (popup && !popup.closed) popup.location.replace(url);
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
      popup?.close();
      if (active()) {
        status.textContent = error.message;
        begin.disabled = error.code === 'OUTCOME_UNKNOWN';
        installation.disabled = begin.disabled;
      }
    }
  });
  const advanced = el(host, 'details');
  advanced.append(el(host, 'summary', 'Choose a GitHub installation'),
    label(host, 'GitHub installation ID (optional)', installation));
  host.append(begin, status, advanced);
}

export function mountProjectForge({slug, ...options}) {
  return mount(options, 'Forge repositories', (host, {accounts, repositories}, save) => {
    if (repositories.length) {
      const list = el(host, 'ul');
      for (const repo of repositories) {
        const account = accounts.find(row => row.id === repo.account_id);
        const item = el(host, 'li', repo.name + ' · ' + repo.base + ' · ' + accountName(account) + ' ');
        if (repo.access === 'read_only') {
          const badge = el(host, 'span', 'read-only');
          badge.className = 'forge-access';
          badge.title = 'Workers can check out, fetch and read this repository, but never push or change its PRs and issues.';
          item.append(badge, ' ');
        }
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
    const access = el(host, 'select');
    access.append(option(host, 'read_write', 'Read and write'), option(host, 'read_only', 'Read-only'));
    const submit = el(host, 'button', 'Save repository link');
    submit.type = 'submit';
    function chooseRepository() {
      const account = accounts.find(row => String(row.id) === chooser.value);
      const choice = account.repositories.find(row => row.id === repo.value);
      const linked = repositories.find(row => row.account_id === account.id && row.repo_id === repo.value);
      base.value = linked?.base ?? choice?.base ?? '';
      access.value = linked?.access ?? 'read_write';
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
    form.append(label(host, 'Forge account', chooser), label(host, 'Repository', repo), label(host, 'Base branch', base), label(host, 'Access', access), submit);
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (repo.value) void save('forge_project_repository_set', {
        project: slug, account_id: Number(chooser.value), repository_id: repo.value, base: base.value.trim(), access: access.value,
      });
    });
    host.append(form);
  });
}


export function mountPrPolicy({slug, ...options}) {
  return mount(options, 'PR rebase reminders', (host, {company, override}, save) => {
    const form = el(host, 'form');
    const limit = input(host, (slug ? override : company) ?? '', true);
    limit.type = 'number';
    limit.min = '0';
    limit.max = '1000';
    limit.step = '1';
    limit.required = false;
    if (slug) limit.placeholder = String(company);
    const help = slug
      ? 'Leave blank to use the company default (' + company + '). Use 0 to turn reminders off.'
      : 'This default applies to projects without an override. Use 0 to turn reminders off.';
    const submit = el(host, 'button', 'Save rebase reminder');
    submit.type = 'submit';
    form.append(label(host, 'Commits behind before reminding to rebase', limit), el(host, 'p', help), submit);
    form.addEventListener('submit', event => {
      event.preventDefault();
      void save('pr_policy_set', {
        ...(slug ? {project: slug} : {}), behind_limit: limit.value === '' ? null : limit.valueAsNumber,
      });
    });
    host.append(form);
  });
}

export function mountProjectForgeCi({slug, ...options}) {
  return mount(options, 'Required CI', (host, {accounts, repositories, ci_gate}, save) => {
    const form = el(host, 'form');
    const gate = el(host, 'input');
    gate.type = 'checkbox';
    gate.checked = ci_gate.enabled;
    const submit = el(host, 'button', 'Save CI requirement');
    submit.type = 'submit';
    form.append(label(host, 'Require CI before sign-off', gate), submit);
    if (!ci_gate.active) form.append(el(host, 'p', 'Saved CI requirements will apply once CI enforcement is active.'));
    form.addEventListener('submit', event => {
      event.preventDefault();
      void save('forge_ci_policy_set', {project: slug, gate: gate.checked}, false);
    });
    host.append(form);
    if (!repositories.length) {
      host.append(el(host, 'p', 'Link a repository to set its required checks.'));
      return;
    }
    host.append(el(host, 'p', 'Required checks are shared by projects that use the same repository and forge account.'));
    for (const repo of repositories) {
      const account = accounts.find(row => row.id === repo.account_id);
      const approved = account?.repositories.find(row => row.id === repo.repo_id);
      if (approved) host.append(requiredChecksForm(host, account, approved, save));
    }
  });
}

function requiredChecksForm(host, account, repository, save) {
  const form = el(host, 'form');
  form.setAttribute('aria-label', 'Required checks for ' + repository.name);
  const fieldset = el(host, 'fieldset');
  fieldset.append(el(host, 'legend', repository.name + ' · ' + accountName(account)));
  const checks = new Set();
  function addCheck(rule = {}) {
    const row = el(host, 'div');
    const name = input(host, rule.name);
    const publisher = input(host, rule.publisher);
    name.maxLength = publisher.maxLength = 200;
    const fields = {name, publisher};
    checks.add(fields);
    row.append(label(host, 'Check name', name), label(host, 'Trusted publisher', publisher),
      button(host, 'Remove check', () => {
        checks.delete(fields);
        row.remove();
      }));
    fieldset.append(row);
  }
  for (const rule of repository.required_checks) addCheck(rule);
  const submit = el(host, 'button', 'Save required checks');
  submit.type = 'submit';
  form.append(fieldset, button(host, 'Add check', () => { if (checks.size < 50) addCheck(); }), submit);
  form.addEventListener('submit', event => {
    event.preventDefault();
    void save('forge_ci_policy_set', {
      account_id: account.id, repository: repository.name,
      checks: [...checks].map(({name, publisher}) => ({name: name.value.trim(), publisher: publisher.value.trim()})),
    }, false);
  });
  return form;
}
