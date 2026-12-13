// Mutable review pointers only. No filesystem access, remote calls or landing evidence.
import { isAbsolute, win32 } from 'node:path';

export type CodeRefFields = {
  repo_url: string | null; local_path: string | null; branch: string | null;
  base_ref: string | null; pr_url: string | null; title: string | null;
};
export type CodeRef = CodeRefFields & {
  id: number; ticket_id: number; version: number;
  added_by: number; added_at: string; updated_by: number; updated_at: string;
};
export const CODE_REF_FIELDS = ['repo_url', 'local_path', 'branch', 'base_ref', 'pr_url', 'title'] as const;

/** Only credential-free HTTPS targets. Reject query/fragment secrets rather than retaining them. */
export function codeRefUrl(value: string): string {
  if (value.length > 2048 || /[\s\\\x00-\x1f\x7f]/.test(value)) throw new Error('Use a credential-free HTTPS URL without whitespace.');
  let u: URL;
  try { u = new URL(value); } catch { throw new Error('Use an absolute HTTPS URL.'); }
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || /%40|%3a/i.test(u.host))
    throw new Error('Use a credential-free HTTPS URL without query or fragment.');
  return u.href;
}

export function normalizeCodeRef(input: Partial<CodeRefFields>): CodeRefFields {
  const out = {} as CodeRefFields;
  for (const k of CODE_REF_FIELDS) {
    const raw = input[k];
    if (raw != null && typeof raw !== 'string') throw new Error(`${k} must be text.`);
    const v = raw?.trim() || null;
    if (v && (v.length > (k.endsWith('url') ? 2048 : 1024) || /[\x00-\x1f\x7f]/.test(v))) throw new Error(`${k} is too long or contains control characters.`);
    out[k] = v;
  }
  if (out.repo_url) out.repo_url = codeRefUrl(out.repo_url);
  if (out.pr_url) out.pr_url = codeRefUrl(out.pr_url);
  if (!out.repo_url && !out.local_path) throw new Error('Give a repository URL or an absolute local checkout path.');
  if (out.local_path && !(isAbsolute(out.local_path) || win32.isAbsolute(out.local_path))) throw new Error('Local checkout path must be absolute.');
  if (!out.branch && !out.pr_url) throw new Error('Give a branch or a PR URL.');
  return out;
}

export function codeRefLabel(r: CodeRefFields): string {
  const match = r.pr_url && /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)\/?$/.exec(r.pr_url);
  return `[${[r.branch, r.pr_url ? match ? '#' + match[3] : r.pr_url : null].filter(Boolean).join(' - ')}]`;
}
/** GitHub branch targets can be constructed without observing the repository. Other hosts retain the repository pointer. */
export function codeRefBranchUrl(r: CodeRefFields): string | null {
  if (!r.repo_url || !r.branch) return r.repo_url;
  const repo = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/?$/.exec(r.repo_url);
  return repo ? `https://github.com/${repo[1]}/${repo[2].replace(/\.git$/, '')}/tree/${r.branch.replace(/^refs\/heads\//, '').split('/').map(encodeURIComponent).join('/')}` : r.repo_url;
}
export function codeRefText(r: CodeRef): string {
  return `ref ${r.id} v${r.version} ${codeRefLabel(r)} — repository: ${r.repo_url ?? '(local only)'}${r.local_path ? `; checkout: ${r.local_path}` : ''}${r.pr_url ? `; PR: ${r.pr_url}` : ''}${r.base_ref ? `; base: ${r.base_ref}` : ''}${r.title ? `; ${r.title}` : ''}`;
}
