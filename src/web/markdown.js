// Markdown for long-form text (KB article bodies, ticket briefs and results, decision context).
// Builds DOM nodes only, never innerHTML: stored text comes from agents and is untrusted. Raw HTML stays literal text,
// links are limited to http(s), mailto, in-page (#…) and harness refs (T-n, C-n, C-n:m, D-n, kb:slug, @handle), and images
// are shown as links (no remote loads). Single newlines inside a paragraph are kept as line breaks, as the plain
// pre-wrap rendering did, because briefs are often written line by line.
//
// renderMarkdown(text, { inline, refHref, compact })
//   inline(text)  → Node for a plain text run (e.g. linkify for T-12 / @handle); default: a text node.
//   refHref(ref)  → href for a harness ref used as a link target, e.g. [the article](kb:harness-web-ui).
//   compact       → when the whole text is one paragraph, return its inline content in a span (for one-liners).

const h = (tag, attrs, kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) if (v != null) e.setAttribute(k, v);
  for (const k of kids || []) if (k != null) e.append(k);
  return e;
};

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)/;
const HEADING = /^ {0,3}(#{1,6})(?:\s+(.*?))?(?:\s+#+)?\s*$/;
const HR = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^ {0,3}> ?/;
const MARKER = /^( *)([-*+]|\d{1,9}[.)])(?: +(.*)|$)/;
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const REF = /^(?:T-\d+|C-\d+(?::[1-9]\d*)?|D-\d+|kb:[a-z0-9-]+|@[a-z0-9][a-z0-9_-]*)$/;

const indentOf = line => line.match(/^ */)[0].length;
const blank = line => !line.trim();
const isTableStart = (lines, i) => lines[i].includes('|') && i + 1 < lines.length && lines[i + 1].includes('-') && TABLE_SEP.test(lines[i + 1]);
const startsBlock = (lines, i) => {
  const l = lines[i];
  return FENCE.test(l) || HEADING.test(l) || HR.test(l) || QUOTE.test(l) || MARKER.test(l) || isTableStart(lines, i);
};

export function safeHref(url, refHref) {
  const u = String(url).trim();
  if (REF.test(u)) return refHref ? refHref(u) : null;
  if (/^(?:https?:\/\/|mailto:)/i.test(u) || u.startsWith('#')) return u;
  return null;
}

function inlineNodes(text, opt, out, linkText = false) {
  const plain = s => {
    const parts = s.split('\n');
    parts.forEach((p, i) => {
      if (i) out.push(h('br'));
      if (p) out.push(linkText ? document.createTextNode(p) : opt.inline(p));
    });
  };
  const re = /\\([\\`*_{}[\]()#+\-.!~|>])|(`+)([^`]|[^`][\s\S]*?[^`])\2(?!`)|(!?)\[([^\]\n]+)\]\(\s*(?:<([^>\n]+)>|((?:[^()\s]|\([^()\s]*\))+))(?:\s+"[^"\n]*")?\s*\)|\*\*(?=\S)([\s\S]*?\S)\*\*|(?<!\w)__(?=\S)([\s\S]*?\S)__(?!\w)|~~(?=\S)([\s\S]*?\S)~~|\*(?=[^\s*])([\s\S]*?[^\s*])\*|(?<!\w)_(?=[^\s_])([\s\S]*?[^\s_])_(?!\w)|<((?:https?:\/\/|mailto:)[^\s>]+)>|(https?:\/\/(?:[^\s<>()]|\([^\s<>()]*\))*(?:[^\s<>().,;:!?'"\]]|\([^\s<>()]*\)))/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    plain(text.slice(last, m.index)); last = m.index + m[0].length;
    if (m[1] != null) out.push(document.createTextNode(m[1]));
    else if (m[2] != null) out.push(h('code', {}, [m[3].replace(/\n/g, ' ')]));
    else if (m[5] != null) {
      const dest = m[6] ?? m[7], href = linkText ? null : safeHref(dest, opt.refHref), label = [];
      inlineNodes(m[5], opt, label, true);
      if (!href) { out.push(...label); continue; }
      const external = /^(?:https?:|mailto:)/i.test(href);
      out.push(h('a', { href, target: external ? '_blank' : null, rel: external ? 'noopener noreferrer' : null, title: m[4] ? 'Image (not loaded): ' + dest : null }, label));
    }
    else if (m[8] != null || m[9] != null) { const k = []; inlineNodes(m[8] ?? m[9], opt, k, linkText); out.push(h('strong', {}, k)); }
    else if (m[10] != null) { const k = []; inlineNodes(m[10], opt, k, linkText); out.push(h('del', {}, k)); }
    else if (m[11] != null || m[12] != null) { const k = []; inlineNodes(m[11] ?? m[12], opt, k, linkText); out.push(h('em', {}, k)); }
    else {
      const url = m[13] ?? m[14];
      out.push(linkText ? document.createTextNode(url) : h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, [url]));
    }
  }
  plain(text.slice(last));
  return out;
}

const inline = (text, opt) => inlineNodes(text, opt, []);

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = []; let cur = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && s[i + 1] === '|') { cur += '|'; i++; }
    else if (s[i] === '|') { cells.push(cur.trim()); cur = ''; }
    else cur += s[i];
  }
  cells.push(cur.trim());
  return cells;
}

function blocks(lines, opt) {
  const out = []; let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (blank(line)) { i++; continue; }
    let m;
    if ((m = line.match(FENCE))) {
      const fence = m[1], pad = indentOf(line), body = [];
      const close = new RegExp(`^ {0,3}${fence[0] === '`' ? '`' : '~'}{${fence.length},}\\s*$`);
      for (i++; i < lines.length && !close.test(lines[i]); i++) body.push(lines[i].slice(Math.min(pad, indentOf(lines[i]))));
      i++;
      out.push(h('pre', {}, [h('code', { 'data-lang': m[2] || null }, [body.join('\n')])]));
      continue;
    }
    if ((m = line.match(HEADING))) {
      out.push(h('h' + Math.min(6, m[1].length + 1), {}, inline(m[2] || '', opt))); i++; continue;
    }
    if (HR.test(line)) { out.push(h('hr')); i++; continue; }
    if (QUOTE.test(line)) {
      const body = [];
      while (i < lines.length && QUOTE.test(lines[i])) body.push(lines[i++].replace(QUOTE, ''));
      out.push(h('blockquote', {}, blocks(body, opt))); continue;
    }
    if ((m = line.match(MARKER))) { i = list(lines, i, opt, out); continue; }
    if (isTableStart(lines, i)) {
      const head = splitRow(lines[i]), align = splitRow(lines[i + 1]).map(c => c.endsWith(':') ? (c.startsWith(':') ? 'center' : 'right') : c.startsWith(':') ? 'left' : null);
      const cell = (tag, text, c) => h(tag, { style: align[c] ? `text-align:${align[c]}` : null }, inline(text, opt));
      const rows = [];
      for (i += 2; i < lines.length && !blank(lines[i]) && lines[i].includes('|'); i++) {
        const cells = splitRow(lines[i]);
        rows.push(h('tr', {}, head.map((_, c) => cell('td', cells[c] ?? '', c))));
      }
      out.push(h('div', { class: 'md-table' }, [h('table', {}, [h('thead', {}, [h('tr', {}, head.map((t, c) => cell('th', t, c)))]), h('tbody', {}, rows)])]));
      continue;
    }
    const para = [line.trim()];
    for (i++; i < lines.length && !blank(lines[i]) && !startsBlock(lines, i); i++) para.push(lines[i].trim());
    out.push(h('p', {}, inline(para.join('\n'), opt)));
  }
  return out;
}

function list(lines, i, opt, out) {
  const first = lines[i].match(MARKER), base = first[1].length, ordered = /\d/.test(first[2]);
  const node = h(ordered ? 'ol' : 'ul', { start: ordered && parseInt(first[2], 10) !== 1 ? String(parseInt(first[2], 10)) : null });
  const items = []; let loose = false;
  while (i < lines.length) {
    const m = lines[i].match(MARKER);
    if (!m || /\d/.test(m[2]) !== ordered || m[1].length > base + 3) break;
    const gap = m[3] == null ? 1 : m[0].length - m[3].length - m[1].length - m[2].length;
    const content = base + m[2].length + (gap > 4 ? 1 : gap);
    const body = [m[3] ?? '']; i++;
    while (i < lines.length) {
      const l = lines[i];
      if (blank(l)) {
        let j = i; while (j < lines.length && blank(lines[j])) j++;
        if (j < lines.length && indentOf(lines[j]) >= content) { body.push(...lines.slice(i, j).map(() => '')); loose = true; i = j; continue; }
        const next = j < lines.length && lines[j].match(MARKER);
        if (next && /\d/.test(next[2]) === ordered && next[1].length <= base + 3) loose = true;
        i = j; break;
      }
      const ind = indentOf(l), mk = l.match(MARKER);
      if (ind >= content) body.push(l.slice(content));
      else if (mk && ind > base) body.push(l.slice(Math.min(ind, content)));
      else if (mk || startsBlock(lines, i)) break;
      else body.push(l.trim());
      i++;
    }
    items.push(body);
  }
  for (const body of items) {
    const kids = blocks(body, opt);
    if (!loose && kids[0]?.tagName === 'P') kids.splice(0, 1, ...kids[0].childNodes);
    node.append(h('li', {}, kids));
  }
  out.push(node);
  return i;
}

export function renderMarkdown(text, options = {}) {
  const opt = { inline: s => document.createTextNode(s), refHref: null, ...options };
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n');
  const nodes = blocks(lines, opt);
  if (opt.compact && nodes.length === 1 && nodes[0].tagName === 'P') return h('span', { class: 'md md-inline' }, [...nodes[0].childNodes]);
  return h('div', { class: 'md' }, nodes);
}
