// Pull request numbers are repository-local, so the shortest unambiguous form depends on context.
// A project linked to exactly one repository shows `#123`. Anywhere else (several linked repositories,
// or no project) the repository name qualifies it: `repo#123`, or `owner/repo#123` when two known
// repositories share a name under different owners. Repositories are lower-case `owner/repo`.

/** @param {string} repository `owner/repo`  @param {number} number
 *  @param {string[]} linked repositories linked to the project in context  @param {string[]} known every repository to check for name clashes */
export function prRefLabel(repository, number, linked = [], known = linked) {
  const repo = String(repository).toLowerCase();
  const own = [...new Set(linked.map(r => r.toLowerCase()))];
  if (own.length === 1 && own[0] === repo) return `#${number}`;
  const name = repo.split('/')[1] ?? repo;
  const clash = [...new Set([...known, ...own].map(r => r.toLowerCase()))].some(r => r !== repo && r.split('/')[1] === name);
  return `${clash ? repo : name}#${number}`;
}

let knownRepos = [];
/** The repositories linked to any project, shared by every place that turns text into links. */
export const setKnownPrRepos = repos => { knownRepos = Array.isArray(repos) ? repos.filter(r => typeof r === 'string') : []; };

/** Resolve `owner/repo` or a bare repo name to one known repository; an ambiguous bare name resolves to nothing. */
export function resolvePrRepo(text, repos = knownRepos) {
  const token = text.toLowerCase();
  if (token.includes('/')) return repos.find(r => r.toLowerCase() === token) ?? null;
  const matches = [...new Set(repos.map(r => r.toLowerCase()))].filter(r => r.split('/')[1] === token);
  return matches.length === 1 ? matches[0] : null;
}

// A ticket page names its project's sole linked repository (and the ticket's own item numbers) so naked
// `#123` in its text can be a pull request. Anywhere else a naked number is never linked.
let context = null;
/** Run a synchronous render with the ticket's pull request context; tickets without a unique repository get none. */
export function withPrContext(ticket, render) {
  const previous = context;
  context = ticket && typeof ticket.pr_repo === 'string' ? { repo: ticket.pr_repo, items: new Set((ticket.items ?? []).map(i => i.id)) } : null;
  try { return render(); } finally { context = previous; }
}

const ITEM_WORD = /\b(?:items?|checks?|checklist|considerations?|risks?|scope)\s*[:,]?\s*$/i;
const PR_WORD = /\b(?:PRs?|pull requests?)\s+$/i;
const SHORTHAND = /(?<![\w./#&:-])(?:([A-Za-z0-9][\w.-]*(?:\/[\w.-]+)?)#|#)([1-9][0-9]{0,9})(?![\w#])/g;

/** The one repository every known repository agrees on, or null when there are none or several. */
const soleRepo = repos => { const all = [...new Set(repos.map(r => r.toLowerCase()))]; return all.length === 1 ? all[0] : null; };

/** Text with pull request shorthand turned into links: `repo#123` and `owner/repo#123` naming a known repository,
 *  naked `#123` inside a ticket whose project has one linked repository (unless it is one of that ticket's items),
 *  and `PR #123` / `pull request #123`, which asks for a pull request outright and so also resolves when only
 *  one repository is known at all. */
export function linkPrRefs(text, doc = document, repos = knownRepos) {
  const frag = doc.createDocumentFragment(); let last = 0;
  for (const m of String(text).matchAll(SHORTHAND)) {
    const number = Number(m[2]);
    // An explicit item reference ("item #4", "T-2 item #4", "checklist #4") is never a pull request, whichever ticket owns it.
    const itemRef = m[1] === undefined && ITEM_WORD.test(text.slice(0, m.index));
    const word = m[1] === undefined ? PR_WORD.exec(text.slice(0, m.index)) : null;
    const repo = m[1] !== undefined ? resolvePrRepo(m[1], repos)
      : word ? (context?.repo ?? soleRepo(repos))
      : context && !itemRef && !context.items.has(number) ? context.repo : null;
    if (!repo) continue;
    const start = Math.max(last, word ? word.index : m.index), end = m.index + m[0].length;
    const a = doc.createElement('a');
    a.href = `https://github.com/${repo}/pull/${number}`; a.target = '_blank'; a.rel = 'noopener noreferrer';
    a.textContent = word ? text.slice(start, end) : m[1] === undefined ? `#${number}` : prRefLabel(repo, number, [], repos);
    frag.append(text.slice(last, start), a); last = end;
  }
  frag.append(text.slice(last)); return frag;
}
