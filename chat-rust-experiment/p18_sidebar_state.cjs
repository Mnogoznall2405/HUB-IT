// From a disposable frontend copy, with the original modules in ../../before/.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const local = createRequire(path.resolve('package.json'));
const { build } = local('esbuild');
const { chromium } = local('playwright');

const entry = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import useSidebar from './src/pages/chat/useChatSidebarDerivedState';
import useSync from './src/pages/chat/useChatConversationSyncCallbacks';
const noop = () => {};
let state, sync, items, props, root, current, reads = 0;
const read = Storage.prototype.getItem;
Storage.prototype.getItem = function (key) { reads++; return read.call(this, key); };
function Probe() {
  const [conversations, setConversations] = React.useState(items);
  current = conversations;
  sync = useSync({
    setConversations, setConversationDetailsById:noop, setMessageReadsItems:noop,
    patchGroupPresence:noop, patchSearchConversations:noop, patchSearchPersonPresence:noop,
    upsertSearchConversation:noop,
  });
  state = useSidebar({...props, conversations});
  return null;
}
window.prepare = n => {
  root?.unmount();
  items = Array.from({length:n}, (_, i) => ({
    id: 'room-'+i, kind:i%2 ? 'direct' : 'group', unread_count:i%5, is_archived:i%17===0,
    last_message_at:new Date(1700000000000-i*1000).toISOString(),
    member_preview:Array.from({length:5},(_,j)=>({user:{id:5*i+j+1}})),
  }));
  const customFolders = Array.from({length:8},(_,j)=>({id:'f'+j}));
  const conversationIdsByFolder = Object.fromEntries(customFolders.map(({id},j) => [
    id, items.filter((_,i)=>(i+j)%4===0).map(x=>x.id),
  ]));
  const folderUnreadCounts = Object.fromEntries(['personal','groups','tasks','ai','archived',
    ...Object.keys(conversationIdsByFolder)].map(k=>[k,n*4]));
  props = {activeConversationId:'room-1', userId:7, deferredMessageText:'draft', conversationFilter:'groups',
    customFolders,conversationIdsByFolder,folderUnreadCounts,aiBots:[],groupUsers:[],groupSelectedUsers:[],
    messageReadsItems:[],searchChats:[],searchPeople:[]};
  localStorage.setItem('chat:draft:7:room-3','other');
  root = createRoot(document.querySelector('main'));
  flushSync(()=>root.render(<Probe/>));
};
window.step = (i,mode) => {
  const item = items[items.length-1-i%(items.length-1)];
  const updated = {...item,last_message_at:new Date(1800000000000+i*1000).toISOString(),unread_count:i+1};
  reads = 0;
  const start = performance.now();
  flushSync(()=>{
    if(mode==='reorder') sync.upsertConversation(updated);
    else sync.updatePresenceInCollections(mode==='absent' ? 100000 : 5*(i%items.length)+1,{is_online:true});
  });
  const ms = performance.now()-start;
  const online = current.filter(row=>row.member_preview.some(m=>m.user.presence?.is_online)).map(r=>r.id);
  return {ms,online,reads,counts:state.conversationFilterCounts,
    drafts:state.draftsByConversation,first:state.filteredConversations[0]?.id};
};`;

async function bundle(before) {
  const result = await build({
    stdin: {contents:entry, loader:'jsx', resolveDir:process.cwd()},
    bundle:true, write:false, minify:true, jsx:'automatic',
    define:{'process.env.NODE_ENV':'"production"', 'import.meta':'{"env":{}}'},
    plugins:before ? [{name:'baseline', setup(builder) {
      builder.onLoad({filter:/(useChatSidebarDerivedState|useChatConversationSyncCallbacks|chatFolderUtils)\.js$/}, args => ({
        contents:fs.readFileSync(path.resolve('../../before',path.basename(args.path)),'utf8'),
        resolveDir:path.dirname(args.path),
      }));
    }}] : [],
  });
  return result.outputFiles[0].text;
}

async function main() {
  assert(process.cwd().replaceAll('\\','/').includes('/.codex_tmp/'));
  const browser = await chromium.launch();
  try {
    const pages = [];
    for (const before of process.argv.includes('--baseline') ? [true] : [true,false]) {
      const page = await browser.newPage({offline:true});
      await page.route('**/*', route => route.fulfill({contentType:'text/html',body:'<main></main>'}));
      await page.goto('http://localhost/');
      await page.addScriptTag({content:await bundle(before)});
      pages.push(page);
    }
    console.log('Chromium',browser.version());
    for (const n of [50,2000]) for (const mode of ['reorder','present','absent']) {
      for (const page of pages) await page.evaluate(n=>prepare(n),n);
      const samples=pages.map(()=>[]), reads=pages.map(()=>0);
      for (let i=0;i<120;i++) {
        const results=[];
        for (const index of (i%2 ? [...pages.keys()].reverse() : [...pages.keys()])) {
          const {ms,reads:count,...state}=await pages[index].evaluate(([i,m])=>step(i,m),[i,mode]);
          if(i>=20) {samples[index].push(ms);reads[index]+=count;}
          results.push(state);
        }
        if(pages.length===2) assert.deepEqual(results[0],results[1]);
      }
      const times=samples.map(values=>{
        values.sort((a,b)=>a-b);
        return [49,94,98].map(i=>+values[i].toFixed(2));
      });
      console.log(JSON.stringify({n,mode,times,reads}));
    }
  } finally {await browser.close();}
}
main().catch(error=>{console.error(error);process.exitCode=1;});
