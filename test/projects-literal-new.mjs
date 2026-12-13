// Independent minimal reproduction against original/fixed module; no native DOM claim.
import assert from 'node:assert/strict';import {pathToFileURL} from 'node:url';
import {documentModel} from './message-dom-model.js';
const moduleURL=process.env.T140_PROJECT_MODULE?pathToFileURL(process.env.T140_PROJECT_MODULE):new URL('../src/web/projects.js',import.meta.url);
const {mountProjects}=await import(moduleURL.href),doc=documentModel(),host=doc.createElement('section'),sidebar=doc.createElement('section');
const view=mountProjects({host,sidebarHost:sidebar,scope:()=>({read:async()=>[{slug:'new',name:'Existing New Project',lead:null,status:'active',health:'green',now:''}],tool:async()=>{throw Error('No mutation expected');}})});
try{
 view.setContext({id:'owned-fixture',name:'Owned fixture'});view.setVisible(true);await view.refresh();
 const row=sidebar.querySelectorAll('button').find(node=>node.getAttribute('data-project')==='new');assert.ok(row);
 for(const fn of row.listeners.get('click'))await fn();
 assert.equal(host.querySelector('[name=slug]').value,'new','literal new must reopen existing project ID');
 assert.equal(host.querySelector('[name=slug]').disabled,true,'existing project ID must be fixed');
 assert.equal(host.querySelector('[name=name]').value,'Existing New Project');
 assert.equal(host.querySelector('button[type=submit]').textContent,'Save changes');
 console.log('PASS literal new has fixed-ID edit identity');
}finally{view.dispose();}
