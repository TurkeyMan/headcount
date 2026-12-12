// Future Find entry adapter, NOT wired into the ordinary index or the frozen core shell.
// Integrator supplies the same createKnowledgeList from /knowledge-base.mjs and an
// already principal/company/eligibility-bound tool. No company selection happens here.
export function createFindAdapter({ createKnowledgeList, el, shell, mountDetail }) {
  const states = new Map(); // Filters only, keyed by integrator's stable company/destination.
  let active, abort, epoch = 0, current;
  function deactivate() {
    epoch++;
    abort?.abort();
    active?.dispose();
    active?.node.replaceChildren(); // Immediately erase result/count DOM on context loss.
    active = null;
    current = null;
    mountDetail(null);
  }
  function activate({ contextKey, eligibilityKey, tool, slug = '' }) {
    if (!contextKey || !eligibilityKey || typeof tool !== 'function') throw Error('Find requires explicit authorized context and eligibility identity.');
    deactivate();
    const token = epoch;
    abort = new AbortController();
    const signal = abort.signal;
    current = { contextKey, eligibilityKey, tool, slug };
    if (!states.has(contextKey)) states.set(contextKey, { query: '', tags: [], types: [] });
    const state = states.get(contextKey);
    active = createKnowledgeList({ el, tool, state, articleSlug: slug,
      onChange: () => { if (token === epoch && current) activate(current); } });
    shell.setSidebar('kb', active.node);
    // mountDetail owns stable-main visibility/children, preserves existing article/editor
    // behavior, and must honor signal/isCurrent around its own asynchronous work.
    mountDetail({ slug, tool, signal, isCurrent: () => token === epoch && !signal.aborted });
    return active.start(); // Always refetch on reactivation, including actor/grant changes.
  }
  return { activate, deactivate, dispose() { deactivate(); states.clear(); } };
}
