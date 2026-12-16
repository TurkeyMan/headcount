// T-304: one reusable cost/token burn panel for any context (company, project, worker, session, ticket).
// Data comes from GET /api/burn (src/burn.ts). Estimates stay labelled as estimates; unknown is never drawn as zero.
// Palette: dataviz reference categorical slots 1-4, validated light (#fff) and dark (#1f1f1d); light contrast < 3:1 → table view + legend.

const SVG = 'http://www.w3.org/2000/svg';
const WINDOWS = [['1h', 'Hour'], ['24h', 'Day'], ['7d', 'Week'], ['30d', '30 days'], ['all', 'All time']];
const QUICK = [['1h', 'Last hour'], ['24h', 'Last day'], ['7d', 'Last week'], ['all', 'All time']];
const COST = [
  { key: 'claude_api_key_usd', label: 'Claude · API-key accounts (SDK estimate)', slot: 1 },
  { key: 'claude_signin_usd', label: 'Claude · sign-in/default (SDK estimate)', slot: 2 },
  { key: 'codex_estimate_usd', label: 'Codex · API-equivalent estimate (partial)', slot: 3, hatch: true },
  { key: 'claude_unknown_usd', label: 'Claude · account basis unknown (SDK estimate)', slot: 4 },
  { key: 'other_reported_usd', label: 'Other runtime · reported', slot: 5 },
  { key: 'agy_estimate_usd', label: 'Antigravity · plan allocation estimate', slot: 5, hatch: true },
];
const TOKENS = [
  { key: 'input', label: 'Input (uncached)', slot: 1 }, { key: 'output', label: 'Output', slot: 2 },
  { key: 'cache_read', label: 'Cache read', slot: 3 }, { key: 'cache_write', label: 'Cache write', slot: 4 },
];
const STYLE = `
.burn { --b1:#257de0; --b2:#f47230; --b3:#00b894; --b4:#f2a600; --b5:#ee7fac; --bsurf:var(--panel,#fff); --bink:var(--ink,#1d1c1a); --bmuted:var(--muted,#6d6a63); --bline:var(--line,#e2dfd8);
  display:flex; flex-direction:column; gap:10px; margin:10px 0; min-width:0; }
@media (prefers-color-scheme: dark) { .burn { --b1:#338ced; --b2:#e76624; --b3:#00a888; --b4:#d28e05; --b5:#e24d8b; } }
.burn .burn-bar { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
.burn .burn-bar h3 { margin:0; font-size:14px; flex:1; min-width:160px; }
.burn .seg { display:inline-flex; border:1px solid var(--bline); border-radius:6px; overflow:hidden; }
.burn .seg button { border:0; background:none; color:var(--bink); padding:3px 9px; font:inherit; font-size:12px; cursor:pointer; }
.burn .seg button[aria-pressed="true"] { background:var(--accent,#2f5d50); color:var(--accent-ink,#fff); }
.burn .tiles { display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:8px; }
.burn .tile { border:1px solid var(--bline); border-radius:8px; padding:8px 10px; background:var(--bsurf); }
.burn .tile .k { font-size:11px; color:var(--bmuted); text-transform:uppercase; letter-spacing:.04em; }
.burn .tile .v { font-size:18px; font-weight:600; color:var(--bink); }
.burn .tile .s { font-size:12px; color:var(--bmuted); }
.burn .chart { position:relative; min-width:0; }
.burn .chart svg { display:block; width:100%; }
.burn .chart text { fill:var(--bmuted); font-size:11px; }
.burn .tip { position:absolute; pointer-events:none; background:var(--bsurf); color:var(--bink); border:1px solid var(--bline); border-radius:6px;
  padding:6px 8px; font-size:12px; box-shadow:0 2px 8px rgba(0,0,0,.15); white-space:nowrap; z-index:2; }
.burn .legend { display:flex; flex-wrap:wrap; gap:4px 14px; font-size:12px; color:var(--bink); }
.burn .legend i { display:inline-block; width:10px; height:10px; border-radius:2px; margin-right:5px; vertical-align:-1px; }
.burn .notes { font-size:12px; color:var(--bmuted); margin:0; }
.burn table { border-collapse:collapse; font-size:12px; width:100%; }
.burn th, .burn td { text-align:left; padding:3px 8px 3px 0; border-bottom:1px solid var(--bline); vertical-align:top; }
.burn td.n, .burn th.n { text-align:right; font-variant-numeric:tabular-nums; }
.burn .unknown { color:var(--warn,#a86a00); }
`;

function h(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) node.addEventListener(k.slice(2), v); else node.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat(Infinity)) if (c != null && c !== false) node.append(c instanceof Node ? c : String(c));
  return node;
}
function s(tag, attrs) { const n = document.createElementNS(SVG, tag); for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, String(v)); return n; }

export const usd = v => v == null ? 'unknown' : v === 0 ? '$0' : Math.abs(v) < 0.01 ? '<$0.01' : '$' + (Math.abs(v) < 100 ? v.toFixed(2) : Math.round(v).toLocaleString());
export const compact = v => v == null ? 'unknown' : v < 1000 ? String(Math.round(v)) : v < 1e6 ? (v / 1e3).toFixed(v < 1e4 ? 1 : 0) + 'k' : v < 1e9 ? (v / 1e6).toFixed(v < 1e7 ? 1 : 0) + 'M' : (v / 1e9).toFixed(1) + 'B';
const tokenSum = t => [t.input, t.output, t.cache_read, t.cache_write].every(x => x == null) ? null : (t.input || 0) + (t.output || 0) + (t.cache_read || 0) + (t.cache_write || 0);
/** Antigravity's plan estimate: fully estimated turns only; partial and unestimated turns are never in the figure. */
export const agyHeadline = a => a.estimated_turns
  ? `Antigravity ≈${usd(a.usd)} plan estimate, estimated for ${a.estimated_turns} of ${a.turns} turns`
  : `Antigravity plan estimate unavailable (${a.turns} turn${a.turns === 1 ? '' : 's'})`;
/** Codex and Antigravity estimates together (both hypothetical), or null when neither has a figure. */
const estimateUsd = t => [t.codex_estimate.usd, t.agy_estimate?.usd].every(x => x == null) ? null : (t.codex_estimate.usd || 0) + (t.agy_estimate?.usd || 0);
const claudeUsd = c =>[c.api_key, c.signin, c.unknown].every(x => x.usd == null) ? null : (c.api_key.usd || 0) + (c.signin.usd || 0) + (c.unknown.usd || 0);
const when = (iso, bucket) => {
  const d = new Date(iso);
  return bucket >= 86400 ? d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: bucket > 7 * 86400 ? '2-digit' : undefined })
    : d.toLocaleString(undefined, { month: bucket >= 6 * 3600 ? 'short' : undefined, day: bucket >= 6 * 3600 ? 'numeric' : undefined, hour: '2-digit', minute: '2-digit' });
};

/** The cost of a totals record as one line of text, each class kept apart. */
export function costLine(t) {
  const parts = [];
  if (t.claude.turns) parts.push(`Claude ${usd(claudeUsd(t.claude))} SDK estimate`);
  if (t.codex_estimate.turns) parts.push(`Codex ≈${usd(t.codex_estimate.usd)} estimate (${t.codex_estimate.covered_turns}/${t.codex_estimate.turns} turns)`);
  const a = t.agy_estimate;
  if (a?.turns) parts.push(agyHeadline(a));
  for (const o of t.other_reported) parts.push(`${o.runtime} ${usd(o.usd)} reported`);
  return parts.length ? parts.join(' · ') : t.turns ? 'cost unknown' : 'no turns';
}

/**
 * Mount a burn panel. `read(query)` returns the /api/burn JSON for a query string such as "scope=staff&id=ada&window=7d".
 * `scopes` is one or more [{ scope, id, label }]; several show a picker (e.g. a worker and its current session).
 * `hrefFor(ref)` turns a breakdown ref (P:x, @x, T-1) into a link, or returns null.
 */
export function mountBurn({ host, read, scopes, window: initial = '7d', metric: initialMetric = 'cost', hrefFor = () => null, title = 'Burn' }) {
  if (!document.getElementById('burn-style')) document.head.append(h('style', { id: 'burn-style' }, STYLE));
  const uid = 'burn' + Math.random().toString(36).slice(2, 8);
  let scope = scopes[0], window = initial, metric = initialMetric, data = null, disposed = false, seq = 0;
  const root = h('section', { class: 'burn', 'aria-label': title });
  host.replaceChildren(root);
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => data && drawChart()) : null;
  let chartHost = null;

  const segment = (options, current, pick, label) => h('div', { class: 'seg', role: 'group', 'aria-label': label },
    options.map(([v, text]) => h('button', { type: 'button', 'aria-pressed': String(v === current), onclick: () => pick(v) }, text)));

  async function load() {
    const mine = ++seq;
    root.replaceChildren(header(), h('p', { class: 'notes' }, 'Loading…'));
    try {
      const q = new URLSearchParams({ scope: scope.scope, window });
      if (scope.id) q.set('id', scope.id);
      const d = await read(q.toString());
      if (disposed || mine !== seq) return;
      data = d; render();
    } catch (e) {
      if (disposed || mine !== seq) return;
      root.replaceChildren(header(), h('p', { class: 'notes err' }, 'Burn unavailable: ' + (e?.message || e)));
    }
  }
  function header() {
    return h('div', { class: 'burn-bar' }, h('h3', {}, title + (data && scopes.length === 1 ? ' · ' + data.scope.label : '')),
      scopes.length > 1 ? segment(scopes.map((x, i) => [i, x.label]), scopes.indexOf(scope), i => { scope = scopes[i]; load(); }, 'Context') : null,
      segment(WINDOWS, window, w => { window = w; load(); }, 'Time window'),
      segment([['cost', 'Cost'], ['tokens', 'Tokens']], metric, m => { metric = m; render(); }, 'Measure'));
  }
  function tiles() {
    return h('div', { class: 'tiles' }, QUICK.map(([w, label]) => {
      const t = data.quick[w];
      const tokens = tokenSum(t.tokens);
      return h('div', { class: 'tile', 'data-window': w }, h('div', { class: 'k' }, label),
        h('div', { class: 'v' }, metric === 'cost' ? (t.claude.turns ? usd(claudeUsd(t.claude)) : estimateUsd(t) != null ? '≈' + usd(estimateUsd(t)) : t.turns ? 'unknown' : '—')
          : (t.turns ? compact(tokens) + ' tok' : '—')),
        h('div', { class: 's' }, metric === 'cost' ? costLine(t) : `${t.turns} turn${t.turns === 1 ? '' : 's'}` + (t.turns && t.tokens.counted_turns < t.turns ? ` · ${t.turns - t.tokens.counted_turns} without tokens` : '')));
    }));
  }
  const seriesDefs = () => metric === 'cost'
    ? COST.filter(d => !['other_reported_usd', 'claude_unknown_usd', 'agy_estimate_usd'].includes(d.key) || data.series.some(p => p[d.key] != null))
    : TOKENS;
  const valueOf = (p, d) => metric === 'cost' ? p[d.key] : p.tokens[d.key];
  const fmt = v => metric === 'cost' ? usd(v) : compact(v);

  function drawChart() {
    const defs = seriesDefs(), pts = data.series;
    const W = Math.max(280, chartHost.clientWidth || 640), H = 190, L = 52, R = 8, T = 8, B = 24, pw = W - L - R, ph = H - T - B;
    const total = p => defs.reduce((n, d) => n + (valueOf(p, d) || 0), 0);
    const max = Math.max(...pts.map(total), 0);
    const nice = (() => { if (!max) return metric === 'cost' ? 1 : 1000; const e = 10 ** Math.floor(Math.log10(max)); return [1, 2, 2.5, 5, 10].map(m => m * e).find(m => m >= max); })();
    const y = v => T + ph - (v / nice) * ph;
    const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, height: H, role: 'img', 'aria-label': `${metric === 'cost' ? 'Cost' : 'Tokens'} per ${Math.round(data.bucket_s / 60)} minutes` });
    const defsEl = s('defs');
    for (const slot of new Set(defs.filter(d => d.hatch).map(d => d.slot))) {
      const pat = s('pattern', { id: uid + 'h' + slot, width: 6, height: 6, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' });
      pat.append(s('rect', { width: 6, height: 6, fill: `var(--b${slot})` }), s('line', { x1: 0, y1: 0, x2: 0, y2: 6, stroke: 'var(--bsurf)', 'stroke-width': 2, 'stroke-opacity': .55 }));
      defsEl.append(pat);
    }
    svg.append(defsEl);
    for (const f of [0, .5, 1]) {
      svg.append(s('line', { x1: L, x2: W - R, y1: y(nice * f), y2: y(nice * f), stroke: 'var(--bline)', 'stroke-width': 1 }));
      const t = s('text', { x: L - 6, y: y(nice * f) + 4, 'text-anchor': 'end' }); t.textContent = fmt(nice * f); svg.append(t);
    }
    const slot = pw / pts.length, bw = Math.max(1, Math.min(28, slot - 2));
    pts.forEach((p, i) => {
      const x = L + i * slot + (slot - bw) / 2;
      let acc = 0;
      const present = defs.filter(d => (valueOf(p, d) || 0) > 0);
      present.forEach((d, j) => {
        const v = valueOf(p, d), y0 = y(acc), y1 = y(acc + v); acc += v;
        const top = j === present.length - 1, gap = j ? 2 : 0, hgt = Math.max(0, y0 - y1 - gap), r = top ? Math.min(4, bw / 2, hgt) : 0;
        const yb = y0 - gap, yt = yb - hgt;
        svg.append(s('path', { d: `M${x},${yb}V${yt + r}Q${x},${yt} ${x + r},${yt}H${x + bw - r}Q${x + bw},${yt} ${x + bw},${yt + r}V${yb}Z`,
          fill: d.hatch ? `url(#${uid}h${d.slot})` : `var(--b${d.slot})`, 'data-series': d.key }));
      });
      if (!p.turns) return;
      const hit = s('rect', { x: L + i * slot, y: T, width: slot, height: ph, fill: 'transparent', 'data-bucket': p.t });
      hit.addEventListener('pointerenter', () => showTip(p, L + i * slot + slot / 2, W));
      hit.addEventListener('pointerleave', () => { tip.hidden = true; });
      svg.append(hit);
    });
    for (const i of [...new Set(W < 520 ? [0, pts.length - 1] : [0, Math.floor((pts.length - 1) / 2), pts.length - 1])]) {
      if (!pts[i]) continue;
      const t = s('text', { x: Math.min(W - R, Math.max(L, L + i * slot + slot / 2)), y: H - 6, 'text-anchor': i === 0 ? 'start' : i === pts.length - 1 ? 'end' : 'middle' });
      t.textContent = when(pts[i].t, data.bucket_s); svg.append(t);
    }
    const tip = h('div', { class: 'tip', hidden: true });
    function showTip(p, cx, w) {
      tip.replaceChildren(h('strong', {}, when(p.t, data.bucket_s)), h('br'), ...defs.flatMap(d => [h('span', {}, h('i', { style: `display:inline-block;width:8px;height:8px;border-radius:2px;margin-right:4px;background:var(--b${d.slot})` }),
        `${d.label}: ${valueOf(p, d) == null ? '—' : fmt(valueOf(p, d))}`), h('br')]),
        `${p.turns} turn${p.turns === 1 ? '' : 's'}` + (metric === 'cost' && p.codex_turns ? ` · Codex estimate covers ${p.codex_covered_turns}/${p.codex_turns}` : '')
        + (metric === 'cost' && p.agy_turns ? ` · Antigravity estimate covers ${p.agy_covered_turns}/${p.agy_turns}` : '')
        + (metric === 'cost' && p.unpriced_turns ? ` · ${p.unpriced_turns} unpriced` : ''));
      tip.hidden = false;
      tip.style.left = Math.min(Math.max(0, cx - 90), Math.max(0, w - 260)) + 'px'; tip.style.top = '4px';
    }
    const legend = h('div', { class: 'legend' }, defs.map(d => h('span', {}, h('i', { style: d.hatch
      ? `background:repeating-linear-gradient(45deg,var(--b${d.slot}) 0 3px,color-mix(in srgb,var(--b${d.slot}) 55%,var(--bsurf)) 3px 5px)` : `background:var(--b${d.slot})` }), d.label)));
    const empty = !data.totals.turns ? h('p', { class: 'notes' }, 'No turns recorded in this window.') : null;
    chartHost.replaceChildren(svg, tip, legend, ...(empty ? [empty] : []));
  }
  function table() {
    const defs = seriesDefs();
    return h('details', {}, h('summary', {}, 'Table view'),
      h('table', {}, h('tr', {}, h('th', {}, 'From'), defs.map(d => h('th', { class: 'n' }, d.label)), h('th', { class: 'n' }, 'Turns')),
        data.series.filter(p => p.turns).map(p => h('tr', {}, h('td', {}, when(p.t, data.bucket_s)), defs.map(d => h('td', { class: 'n' }, valueOf(p, d) == null ? '—' : fmt(valueOf(p, d)))),
          h('td', { class: 'n' }, p.turns)))));
  }
  function summary() {
    const t = data.totals, lines = [];
    lines.push(`Selected window: ${t.turns} turn${t.turns === 1 ? '' : 's'}. ${costLine(t)}.`);
    if (t.claude.turns) lines.push('Claude by account basis: ' + [['API-key accounts', t.claude.api_key], ['sign-in/default accounts', t.claude.signin], ['no or deleted account (basis unknown)', t.claude.unknown]].filter(([, c]) => c.turns)
      .map(([name, c]) => `${name} ${usd(c.usd)} over ${c.turns} turn${c.turns === 1 ? '' : 's'}${c.priced_turns < c.turns ? ` (${c.turns - c.priced_turns} without a cost)` : ''}`).join('; ') + '.');
    if (t.codex_estimate.turns) lines.push(`Codex estimate (rates ${t.codex_estimate.rate_version}): covers ${t.codex_estimate.covered_turns} of ${t.codex_estimate.turns} turns; ${t.codex_estimate.unsupported_turns} with an unpriced model; cache writes excluded.`);
    const a = t.agy_estimate;
    if (a?.turns) {
      const why = Object.entries(a.reasons).map(([k, n]) => `${n} ${k}`).join(', ');
      const partial = Object.entries(a.partials).map(([k, p]) => `${p.turns} ${k}, ${usd(p.usd)} measured`).join('; ');
      lines.push(`${agyHeadline(a)} (${a.allocation_version}). ${a.partial_turns} partial${partial ? ` (${partial})` : ''}; ${a.unestimated_turns} unestimated${why ? ` (${why})` : ''}; ${a.pending_turns} awaiting their quota probe.`
        + (a.conflict_turns ? ` ${a.conflict_turns} turn${a.conflict_turns === 1 ? '' : 's'} had conflicting quota readings.` : '') + ` ${a.method}`);
    }
    if (t.unpriced_turns) lines.push(`${t.unpriced_turns} turn${t.unpriced_turns === 1 ? '' : 's'} with no cost figure at all.`);
    const tk = t.tokens;
    lines.push(`Tokens: input ${compact(tk.input)}, output ${compact(tk.output)}, cache read ${compact(tk.cache_read)}, cache write ${compact(tk.cache_write)}` + (tk.counted_turns < t.turns ? ` (${t.turns - tk.counted_turns} turns reported none)` : '') + '.');
    const sp = t.cache_write_split;
    if (sp) lines.push(sp.turns ? `Cache write split (main loop only, ${sp.turns}/${sp.of_turns} turns): 5m ${compact(sp.w5m)}, 1h ${compact(sp.w1h)}, unsplit ${compact(sp.unsplit)}.` : 'Cache write split: not reported for these turns.');
    return h('div', {}, lines.map(l => h('p', { class: 'notes' }, l)),
      data.unavailable.length ? h('p', { class: 'notes unknown' }, 'Unknown, not zero: ' + data.unavailable.map(u => `${u.account} (${u.provider})`).join(', ') + ' — ' + data.unavailable[0].reason) : null);
  }
  function breakdowns() {
    return data.breakdowns.filter(b => b.rows.length).map(b => h('details', { open: data.breakdowns.length === 1 || b.by === 'project' },
      h('summary', {}, `By ${b.by}`),
      h('table', {}, h('tr', {}, h('th', {}, b.by[0].toUpperCase() + b.by.slice(1)), h('th', { class: 'n' }, 'Claude (SDK est.)'), h('th', { class: 'n' }, 'Codex (est.)'), h('th', { class: 'n' }, 'Antigravity (est.)'), h('th', { class: 'n' }, 'Tokens'), h('th', { class: 'n' }, 'Turns')),
        b.rows.map(r => { const href = r.ref ? hrefFor(r.ref) : null; return h('tr', {},
          h('td', {}, href ? h('a', { href }, r.label) : r.label),
          h('td', { class: 'n' }, r.claude_sdk_usd == null ? '—' : usd(r.claude_sdk_usd)),
          h('td', { class: 'n' }, r.codex_turns ? `≈${usd(r.codex_estimate_usd)} (${r.codex_covered_turns}/${r.codex_turns})` : '—'),
          h('td', { class: 'n' }, !r.agy_turns ? '—' : r.agy_covered_turns ? `≈${usd(r.agy_estimate_usd)} (${r.agy_covered_turns}/${r.agy_turns})` : `unavailable (0/${r.agy_turns})`),
          h('td', { class: 'n' }, r.tokens == null ? h('span', { class: 'unknown' }, 'unknown') : compact(r.tokens)), h('td', { class: 'n' }, r.turns)); }))));
  }
  function render() {
    chartHost = h('div', { class: 'chart' });
    root.replaceChildren(header(), tiles(), chartHost, table(), summary(), ...breakdowns(),
      h('p', { class: 'notes' }, Object.values(data.notes).join(' ')));
    drawChart();
    ro?.disconnect(); ro?.observe(chartHost);
  }
  load();
  return {
    refresh: load,
    setScopes(next) { scopes = next; scope = scopes[0]; load(); },
    dispose() { disposed = true; ro?.disconnect(); },
  };
}
