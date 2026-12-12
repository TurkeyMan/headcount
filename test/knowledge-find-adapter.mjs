import assert from 'node:assert/strict';
import { createFindAdapter } from '../integration/t131-find-adapter.mjs';
const lists = [], details = [];
let sidebar;
const toolA = () => {}, toolB = () => {};
const adapter = createFindAdapter({ el: () => {}, shell: { setSidebar: (key, node) => { assert.equal(key, 'kb'); sidebar = node; } },
  mountDetail: detail => details.push(detail),
  createKnowledgeList: config => {
    const list = { config, node: { cleared: false, replaceChildren() { this.cleared = true; } }, disposed: false, starts: 0,
      start() { this.starts++; }, dispose() { this.disposed = true; } };
    lists.push(list); return list;
  } });
adapter.activate({ contextKey: 'company-a/kb', eligibilityKey: 'actor-a/grant1', tool: toolA });
const a = lists.at(-1), detailA = details.at(-1);
a.config.state.query = 'Retry'; a.config.state.tags = ['shared']; a.config.state.types = ['tickets'];
adapter.activate({ contextKey: 'company-b/kb', eligibilityKey: 'actor-b/grant1', tool: toolB });
assert.equal(a.disposed, true); assert.equal(a.node.cleared, true);
assert.equal(detailA.signal.aborted, true); assert.equal(detailA.isCurrent(), false);
assert.equal(lists.at(-1).config.state.query, '');
assert.equal(lists.at(-1).config.tool, toolB);
const count = lists.length;
a.config.onChange(); assert.equal(lists.length, count, 'old context callback is inert');
adapter.activate({ contextKey: 'company-a/kb', eligibilityKey: 'actor-a/grant2', tool: toolA });
const restored = lists.at(-1);
assert.equal(restored.config.state.query, 'Retry');
assert.deepEqual(restored.config.state.tags, ['shared']);
assert.deepEqual(restored.config.state.types, ['tickets']);
assert.equal(restored.starts, 1, 'reactivation refetches rather than retaining old results');
assert.equal(sidebar, restored.node);
adapter.deactivate(); assert.equal(restored.node.cleared, true);
adapter.dispose();
console.log('PASS: separate future adapter restores filters, clears results, invalidates actor/context epochs, injects bound tool and refetches. Not core-shell integration.');
