import { readFileSync } from 'node:fs';
import type { Harness, Position, Session, Staff } from './harness.ts';
import { boundIndex, MEMORY_FETCH_HINT } from './memory-index.ts';

type Entry = 'assignment' | 'brief' | 'handover' | 'review' | 'review-legacy' | 'revival';
type Bindings = Record<string, string>;
type Article = { slug: string; version: number; body: string };
const templateRoot = new URL('./startup/', import.meta.url);
const templates = new Map<string, string>();
const MAX_DOCUMENT = 64 * 1024;
const MAX_FRAGMENT = 16 * 1024;
const MAX_INCLUDES = 32;
const MAX_DEPTH = 5;

/** A selected guidance record cannot be rendered. Deterministic: retrying without a record change fails the same way. */
export class StartupGuidanceError extends Error {}

function template(name: string, values: Bindings, slots: Bindings = {}): string {
  let text = templates.get(name);
  if (text === undefined) {
    text = readFileSync(new URL(name + '.md', templateRoot), 'utf8').replace(/\r\n/g, '\n').trimEnd();
    templates.set(name, text);
  }
  return text.replace(/\{\{(value|include\??) ([\w.:-]+)\}\}/g, (directive, operation: string, key: string) => {
    const bindings = operation === 'value' ? values : slots;
    if (Object.hasOwn(bindings, key)) return bindings[key];
    if (operation === 'include?') return '';
    throw new Error(`Unbound startup directive in ${name}: ${directive}`);
  });
}

export function renderEntry(entry: Entry, values: Bindings): string {
  const lifecycle = entry === 'assignment' ? 'ticket'
    : entry === 'review' || entry === 'review-legacy' ? 'reviewer' : undefined;
  return template(`entry/${entry}`, values, testingGuidance(lifecycle)).trim();
}

function testingGuidance(lifecycle: 'ticket' | 'reviewer' | 'brief' | undefined): Bindings {
  return lifecycle && lifecycle !== 'brief'
    ? { 'headcount:testing': template(`testing/${lifecycle}`, {}) }
    : {};
}

/** Expand explicit company-local KB references in selected records only. */
export function expandStartupGuidance(read: (slug: string) => Article | undefined, diagnostics: Set<string>) {
  const references = new Map<string, Article>();
  const cache = new Map<string, Article | undefined>();
  let remaining = MAX_INCLUDES;
  function expand(body: string, ancestors: readonly string[], used: Map<string, Article>): string {
    if (Buffer.byteLength(body) > MAX_FRAGMENT) {
      diagnostics.add('Startup guidance exceeds the fragment limit');
      return '';
    }
    let fence: string | undefined;
    let expansionBytes = Buffer.byteLength(body);
    const result = body.split('\n').map(line => {
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (marker) {
        if (!fence) fence = marker[1];
        else if (fence[0] === marker[1][0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
        return line;
      }
      if (fence) return line;
      const slug = /^ {0,3}@include\((kb:[a-z0-9][a-z0-9-]{0,59})\)[ \t\r]*$/.exec(line)?.[1];
      if (!slug) return line;
      if (ancestors.includes(slug) || ancestors.length >= MAX_DEPTH || remaining-- <= 0) {
        diagnostics.add(`Include limit or cycle: ${slug}`);
        return '@' + slug;
      }
      if (!cache.has(slug)) cache.set(slug, read(slug));
      const article = cache.get(slug);
      if (!article) {
        diagnostics.add(`Unavailable startup guidance: ${slug}`);
        return '@' + slug;
      }
      if (Buffer.byteLength(article.body) > MAX_FRAGMENT) {
        diagnostics.add(`Startup guidance too large: ${slug}`);
        return '@' + slug;
      }
      const nested = new Map<string, Article>();
      const expanded = expand(article.body, [...ancestors, slug], nested);
      const extra = Buffer.byteLength(expanded) - Buffer.byteLength(line);
      if (expansionBytes + extra > MAX_FRAGMENT) {
        diagnostics.add(`Startup guidance exceeds the document limit: ${slug}`);
        return '@' + slug;
      }
      expansionBytes += extra;
      used.set(slug, article);
      for (const [key, source] of nested) used.set(key, source);
      return expanded;
    }).join('\n');
    return result.trim();
  }
  return { expand: (body: string) => expand(body, [], references), references };
}

export function startupDocuments(h: Harness, session: Session, staff: Staff, role: Position | undefined,
  task?: { message: string; startingPoints: string }) {
  const config = h.startupGuidance();
  if (!config) return;
  const ticket = session.ticket_id ? h.ticket(session.ticket_id) : undefined;
  // T-2: the ticket's project wins; without one, the role's project is the default context.
  const projectId = ticket?.project_id ?? role?.project_id ?? null;
  const project = projectId ? h.project(projectId) : undefined;
  const managers = h.managersOf(staff).map(person => '@' + person.handle);
  const lifecycle = ticket
    ? ticket.assignee_id === staff.id ? 'ticket'
      : h.itemsOf('ticket', ticket.id).some(item => item.reviewer_id === staff.id && item.state !== 'struck') ? 'reviewer' : undefined
    : role?.kind === 'worker' ? 'brief' : undefined;
  const diagnostics = new Set<string>();
  const { expand, references } = expandStartupGuidance(slug => h.startupArticle(slug), diagnostics);
  const roleText = role?.role_prompt.trim();
  // A selected record that is too large is refused, not dropped: a worker must never run without its company, project or role guidance.
  const bounded = (what: string, text: string | undefined) => {
    if (text && Buffer.byteLength(text) > MAX_FRAGMENT) throw new StartupGuidanceError(`Startup guidance for ${what} is over ${MAX_FRAGMENT / 1024} KiB; shorten it before this worker can start`);
    return text;
  };
  bounded('the company', config.company_text); bounded(`project ${project?.slug}`, project?.startup_guidance ?? undefined); bounded(`role ${role?.slug}`, roleText);
  const guide = template('AGENTS', {
    'agent.name': staff.name, 'agent.handle': staff.handle, 'role.title': role?.title ?? 'Agent',
    'role.summary': role?.description ?? '',
    'company.label': config.company_name ? ' · Organization: ' + config.company_name : '',
    'project.label': project ? ' · Project: ' + project.name : '',
    'agent.reporting': managers.length ? '\n\nYou report to ' + managers.join(', ') + '.' : '',
  }, {
    'headcount:workflow': template('WORKFLOW', {}),
    ...(config.company_text ? { 'company:standards': expand(config.company_text) } : {}),
    ...(project?.startup_guidance ? { 'project:standards': expand(project.startup_guidance) } : {}),
    ...(roleText ? { 'headcount:role-guidance': template('ROLE-GUIDANCE', {}, { 'role:guidance': expand(roleText) }) } : {}),
    ...(lifecycle ? { 'headcount:lifecycle': template('lifecycle/' + lifecycle, {}, testingGuidance(lifecycle)) } : {}),
  });
  const provenance = [...references.values()].map(article => `${article.slug} v${article.version}`).join(', ');
  const homeText = guide.trim() + '\n'
    + (provenance ? `\n<!-- Startup KB revisions: ${provenance} -->\n` : '');
  if (Buffer.byteLength(homeText) > MAX_DOCUMENT) throw new StartupGuidanceError('Rendered home instructions exceed the document limit; shorten the company, project or role guidance');
  if (!task) return { homeText, diagnostics };
  // Only the index: key and summary per memory. Bodies are read on demand with context_get.
  const full = h.memoryIndex(staff.id, { ticketId: session.ticket_id, positionId: role?.id ?? session.position_id });
  const memory = boundIndex(full);
  const notes = (lines: string[]) => lines.map(line => `- ${line}`).join('\n');
  const group = (title: string, scope: string, lines: string[]) => lines.length ? [`**${title}** (\`${scope}\`)\n\n${notes(lines)}`] : [];
  const personal = notes(memory.personal);
  const shared = memory.roles.flatMap(r => group(r.title, r.slug, r.lines)).join('\n\n');
  const projects = memory.projects.flatMap(p => group(p.name, `P:${p.slug}`, p.lines)).join('\n\n');
  const more = [...full.personal, ...full.roles.flatMap(r => r.entries), ...full.projects.flatMap(p => p.entries)].some(e => e.more);
  const fetch = [memory.omitted, more ? MEMORY_FETCH_HINT : null].filter(Boolean).join('\n\n');
  const continuity = personal || shared || projects ? template('context/SEAT', {}, {
    ...(personal ? { 'headcount:personal-side-context': template('context/PERSONAL', { 'context.personal': personal }) } : {}),
    ...(shared ? { 'headcount:role-side-context': template('context/ROLES', { 'context.roles': shared }) } : {}),
    ...(projects ? { 'headcount:project-side-context': template('context/PROJECTS', { 'context.projects': projects }) } : {}),
    ...(fetch ? { 'headcount:memory-fetch': fetch } : {}),
  }).replace(/\n{3,}/g, '\n\n').trim() : '';
  const taskPrompt = template('INITIAL-PROMPT', { 'task.discovery': task.startingPoints }, {
    'task:entry': task.message,
    ...(continuity ? { 'headcount:seat-continuity': continuity } : {}),
  }).trimEnd();
  return { homeText, taskPrompt, diagnostics, hasPersonalNotes: !!personal };
}
