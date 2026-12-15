import assert from 'node:assert/strict';
import {TICKET_STATES,filterTickets,ticketFilterState} from '../src/web/ticket-filters.js';
const rows=[
 {ref:'T-1',status:'open',title:'One',tags:['alpha','beta','beta']},
 {ref:'T-2',status:'blocked',title:'Two',tags:['alpha']},
 {ref:'T-3',status:'done',title:'Three',tags:['beta']},
 {ref:'T-4',status:'cancelled',title:'Four',tags:['alpha','beta']},
 {ref:'T-5',status:'backlog',title:'Five',tags:['gamma']},
 {ref:'T-6',status:'review',title:'Six',tags:[]},
 {ref:'T-7',status:'in_progress',title:'Seven',tags:['alpha','delta']},
 {ref:'T-8',status:'signed_off',title:'Eight',tags:[]},
];
const ids=r=>r.visible.map(t=>t.ref);
const count=(r,tag)=>r.tags.find(t=>t.tag===tag)?.count;
assert.deepEqual(TICKET_STATES,['backlog','open','in_progress','blocked','review','signed_off','done','cancelled']);
let r=filterTickets(rows);assert.equal(r.visible.length,8);assert.equal(r.states.length,8);assert.ok(r.states.every(s=>s.count===1&&!s.selected));
assert.equal(count(r,'beta'),3,'duplicate tag on one ticket counted once');
assert.deepEqual(ids(filterTickets(rows,{states:['done']})),['T-3']);
assert.deepEqual(ids(filterTickets(rows,{states:['signed_off']})),['T-8']);
assert.deepEqual(ids(filterTickets(rows,{states:['open','done']})),['T-1','T-3']);
assert.deepEqual(ids(filterTickets(rows,{tags:['alpha','beta']})),['T-1','T-4']);
assert.deepEqual(ids(filterTickets(rows,{states:['open','done','cancelled'],tags:['alpha','beta']})),['T-1','T-4']);
r=filterTickets(rows,{tags:['alpha']});assert.equal(count(r,'alpha'),4);assert.equal(count(r,'beta'),2);assert.equal(count(r,'gamma'),undefined);assert.equal(count(r,'delta'),1);
r=filterTickets(rows,{states:['done'],tags:['alpha']});assert.equal(r.visible.length,0);assert.deepEqual(r.tags,[{tag:'alpha',count:0,selected:true}]);assert.equal(r.states.length,8);
r=filterTickets(rows,{tags:['alpha','missing']});assert.equal(r.visible.length,0);assert.ok(r.tags.every(t=>t.selected&&t.count===0));
r=filterTickets(rows,{query:'ONE',tags:['alpha']});assert.deepEqual(ids(r),['T-1']);assert.equal(count(r,'beta'),1);
assert.equal(filterTickets(rows,{query:'no matches',tags:['alpha']}).tags[0].count,0);
const state=ticketFilterState({states:['done','done'],tags:['beta','alpha','alpha'],query:'One'});assert.deepEqual(state.states,['done']);assert.deepEqual(state.tags,['alpha','beta']);assert.ok(Object.isFrozen(state)&&Object.isFrozen(state.states)&&Object.isFrozen(state.tags));
assert.equal(filterTickets(rows,{}).visible.length,8,'clearing means all states');
assert.deepEqual(rows[0].tags,['alpha','beta','beta'],'source rows not mutated');
console.log('PASS filter model: eight defaults, OR states, AND tags, combined groups, exact visible facets, selected-zero removal state, query, clearing, immutable snapshots.');
