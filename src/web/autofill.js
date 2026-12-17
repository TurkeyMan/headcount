// Password managers and browsers treat any text box named like a person ("Name", "Handle", "Email") as Contact Info or a login and
// cover the page with a popup. This stamps the standard opt-out attributes on every field that is not a real credential, including
// fields the page builds later, so dialogs and editors need no per-input care. Credential fields keep their own autocomplete
// (username, current-password, new-password) so a password manager still works where it is meant to.
const IGNORE = ['data-lpignore', 'data-1p-ignore', 'data-bwignore', 'data-protonpass-ignore', 'data-nordpass-ignore'];
const CREDENTIAL = /^(?:username|current-password|new-password|one-time-code|webauthn)\b|\bwebauthn\b/;
const FIELDS = 'input, textarea, select, form';

export function isCredential(el) {
  if (el.type === 'password') return true;
  return CREDENTIAL.test(el.getAttribute('autocomplete') ?? '');
}

export function suppressAutofill(el) {
  if (el.tagName === 'FORM' ? el.querySelector('input[type=password]') : isCredential(el)) return;
  if (el.tagName === 'INPUT' && /^(?:checkbox|radio|range|button|submit|reset|file|hidden)$/.test(el.type)) return;
  el.setAttribute('autocomplete', 'off');
  for (const attribute of IGNORE) el.setAttribute(attribute, 'true');
  el.setAttribute('data-form-type', 'other');
}

export function installAutofillSuppression(root = document) {
  const sweep = node => {
    if (node.nodeType !== 1) return;
    if (node.matches(FIELDS)) suppressAutofill(node);
    for (const field of node.querySelectorAll(FIELDS)) suppressAutofill(field);
  };
  sweep(root.documentElement ?? root);
  const observer = new MutationObserver(records => { for (const record of records) for (const node of record.addedNodes) sweep(node); });
  observer.observe(root.documentElement ?? root, { childList: true, subtree: true });
  return () => observer.disconnect();
}
