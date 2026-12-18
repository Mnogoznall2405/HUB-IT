# Run from repository root using a fresh pwsh -NoProfile process. No builds or temp files.
param([switch]$ControlsOnly)
$ErrorActionPreference = 'Stop'
$desktop = (Resolve-Path desktop).Path
$copy = (Resolve-Path .codex_tmp/dc6b197a/desktop).Path
$bin = (Resolve-Path "$copy/Hub.Desktop.Tests/bin/Release/*/win-x64").Path
$files = Get-ChildItem $copy -File -Recurse | Where-Object {
    $_.FullName -notmatch '\\(bin|obj)\\|\\NuGet\\Migrations\\1$'
}
if ($files.Count -ne 469) { throw 'Unexpected snapshot' }
foreach ($file in $files) {
    $relative = $file.FullName.Substring($copy.Length)
    if ((Get-FileHash $file.FullName).Hash -ne (Get-FileHash "$desktop$relative").Hash) {
        throw "Snapshot mismatch $relative"
    }
}
# Only the selected tests were copied. Ignore generated temporary WPF project files.
foreach ($project in 'Hub.Desktop','Hub.Desktop.UpdateCore','Hub.Desktop.UpdateRunner') {
    Get-ChildItem "$desktop/$project" -Recurse -File -Include *.cs,*.xaml,*.csproj | Where-Object {
        $_.FullName -notmatch '\\(bin|obj)\\|_wpftmp\.csproj$'
    } | ForEach-Object {
        if (!(Test-Path ($copy + $_.FullName.Substring($desktop.Length)))) { throw "Missing $_" }
    }
}
foreach ($name in 'HUB.Desktop','Hub.Desktop.Tests') {
    $pdb = [Reflection.Metadata.MetadataReaderProvider]::FromPortablePdbStream([IO.File]::OpenRead("$bin/$name.pdb"))
    $pe = [Reflection.PortableExecutable.PEReader]::new([IO.File]::OpenRead("$bin/$name.dll"))
    try {
        $reader = $pdb.GetMetadataReader()
        $cv = $pe.ReadDebugDirectory() | Where-Object Type -eq CodeView
        if ($pe.ReadCodeViewDebugDirectoryData($cv).Guid -ne [Guid]::new([byte[]]$reader.DebugMetadataHeader.Id[0..15])) {
            throw "Unmatched PDB: $name"
        }
        $n = 0
        foreach ($handle in $reader.Documents) {
            $doc = $reader.GetDocument($handle)
            $path = $reader.GetString($doc.Name)
            if ($path -match '\\obj\\') { continue }
            if (!$path.StartsWith("$(Split-Path $copy)\") -or
                [Convert]::ToHexString($reader.GetBlobBytes($doc.Hash)) -ne (Get-FileHash $path).Hash) {
                throw "Compilation input differs: $path"
            }
            $n++
        }
        "$name : $n non-generated documents; SHA256 $((Get-FileHash "$bin/$name.dll").Hash)"
    } finally { $pdb.Dispose(); $pe.Dispose() }
}
$null = [Reflection.Assembly]::LoadFrom("$bin/HUB.Desktop.dll")
$tests = [Reflection.Assembly]::LoadFrom("$bin/Hub.Desktop.Tests.dll")
function New-Fixture($name) {
    [Activator]::CreateInstance($tests.GetType("Hub.Desktop.Tests.DesktopSystemLifecycleTests+$name",$true),$true)
}

# Replay the actual C# bridge payloads in JS. Delay is time waiting for the bridge,
# independent of the time spent asleep before the OS event.
$samples = @{}
foreach ($kind in 'resume','network') {
    foreach ($delay in 0,5000,30000,120000,120001) {
        $clock = [DateTimeOffset]::Parse('2026-01-01T00:00:00.750Z')
        $now = [Func[DateTimeOffset]]{ $clock }
        $windows = [Hub.Desktop.Lifecycle.DesktopWindowManager]::new([uri]'https://unit.invalid/')
        $bus = [Hub.Desktop.Lifecycle.DesktopSystemLifecycleBroadcaster]::new($windows,$now)
        $windows.AttachLifecycleBroadcaster($bus)
        $window = New-Fixture DesktopWindowManagerTestsWindow
        $windows.RegisterPrimary($window)
        $scheduler = New-Fixture ManualDelayScheduler
        $source = [Hub.Desktop.Lifecycle.DesktopSystemLifecycleCoalescer]::new($scheduler,$now)
        $source.add_Coalesced({param($sender,$eventArgs) $windows.PublishSystemLifecycle($eventArgs)})
        1..100 | ForEach-Object {
            if ($kind -eq 'resume') { $source.HandleResume() }
            else { $source.HandleNetworkAvailability($_ % 2 -eq 0) }
        }
        $clock = $clock.Add([Hub.Desktop.Lifecycle.DesktopSystemLifecycleCoalescer]::Debounce)
        $scheduler.RunPending()
        if ($source.Generation -ne 1 -or $window.LifecycleMessages.Count) { throw 'Debounce/ready' }
        $clock = $clock.AddMilliseconds($delay)
        $window.BridgeReady = $true
        1..5 | ForEach-Object { $windows.NotifyBridgeReady($window) }
        if ($window.LifecycleMessages.Count -ne [int]($delay -le 120000)) { throw "TTL $delay" }
        if ($window.LifecycleMessages.Count) {
            $msg = $window.LifecycleMessages[0]
            $bus.Publish($msg)
            if ($window.LifecycleMessages.Count -ne 1) { throw 'Duplicate C# generation' }
            $samples["$kind$delay"] = [Hub.Desktop.Interop.DesktopBridgeProtocol]::CreateSystemLifecycleMessage($msg) | ConvertFrom-Json -DateKind String
        }
        $source.Dispose()
    }
}
'C# debounce / bridge pending / duplicate / TTL: 10 cases OK'

$env:NODE_OPTIONS = ''
$env:NODE_DISABLE_COMPILE_CACHE = '1'
$env:P17_SAMPLES = $samples | ConvertTo-Json -Compress
$env:P17_CONTROLS_ONLY = [int]$ControlsOnly.IsPresent
@'
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const ts = require('./mobile-hub/node_modules/typescript/lib/typescript.js');
const samples = JSON.parse(process.env.P17_SAMPLES);
const start = Date.parse('2026-01-01T00:00:00.750Z');
const programs = new Map();
const noop = () => {};
const auth = { useAuth: () => ({user:{id:1}, hasPermission:() => true}) };
const base = { API_V1_BASE:'https://unit.invalid/api/v1' };
const path = {
  m:'mobile-hub/src/chat/', app:'mobile-hub/src/lifecycle/',
  w:'WEB-itinvent/frontend/src/lib/', thread:'WEB-itinvent/frontend/src/pages/chat/',
  boot:'WEB-itinvent/frontend/src/components/chat/',
};
// Transpile entire source files, not selected branches. Only explicit imports are served.
function load(context, name, imports = {}) {
  if (!programs.has(name)) {
    const js = ts.transpileModule(fs.readFileSync(name,'utf8'), {
      fileName:name, compilerOptions:{target:ts.ScriptTarget.ES2022, module:ts.ModuleKind.CommonJS, jsx:ts.JsxEmit.React},
    }).outputText;
    programs.set(name, new vm.Script(`(function(exports,require){${js}\n})`, {filename:name}));
  }
  const out = {};
  programs.get(name).runInContext(context)(out, key => {
    assert(Object.hasOwn(imports,key),`Unbound import ${name}: ${key}`);
    return imports[key];
  });
  return out;
}
const settle = () => new Promise(resolve => setImmediate(resolve));
function harness(seed) {
  let now = start, id = 0, request = 0;
  const timers = new Map(), sockets = [], effects = [];
  function schedule(callback, ms, repeat=0) {
    timers.set(++id, {callback, at:now + Math.round(ms), repeat});
    return id;
  }
  async function until(end) {
    await settle();
    for (let limit=10000; limit>0; limit--) {
      let next;
      for (const [key,t] of timers) if (t.at <= end && (!next || t.at < next.at)) next={...t,key};
      if (!next) { now = end; return; }
      now = Math.max(now,next.at);
      if (next.repeat) timers.get(next.key).at = now + next.repeat;
      else timers.delete(next.key);
      next.callback();
      await settle();
    }
    throw Error('Timer loop');
  }
  class WS {
    static CONNECTING=0; static OPEN=1; static CLOSING=2; static CLOSED=3;
    readyState=0; sent=[]; created=now;
    constructor() {
      sockets.push(this);
      const reachable = now >= h.online;
      schedule(() => {
        if (this.readyState !== 0) return;
        if (!reachable) return this.drop();
        this.readyState=1; this.opened=now; this.onopen();
      },25);
    }
    drop() { this.close(); this.onclose?.({code:1006}); }
    close() { this.readyState=3; }
    input(frame) { this.onmessage?.({data:JSON.stringify(frame)}); }
    send(text) {
      const cmd = JSON.parse(text);
      this.sent.push(cmd);
      if (this.dead || now < h.online) return;
      if (cmd.request_id) schedule(() => {
        const ack = {type:cmd.type==='chat.ping'?'chat.pong':'chat.command.ok',request_id:cmd.request_id,payload:{}};
        this.input(ack); this.input(ack);
      },1);
    }
  }
  const rand = Object.create(Math);
  rand.random = () => ((seed = (Math.imul(seed,1664525)+1013904223)>>>0)/2**32);
  const win = Object.assign(new EventTarget(), {
    location:new URL(base.API_V1_BASE), WebSocket:WS,
    setTimeout:schedule, setInterval:(fn,ms)=>schedule(fn,ms,ms),
    clearTimeout:id=>timers.delete(id), clearInterval:id=>timers.delete(id),
  });
  const context = vm.createContext({
    ...win, window:win, document:new EventTarget(), URL, CustomEvent,
    Date:class extends Date {static now(){return now}}, Math:rand,
    crypto:{randomUUID:()=>`id-${++request}`},
  });
  const h = {context,win,timers,sockets,until,effects,online:0,
    react:{useRef:current=>({current}),useEffect:effect=>effects.push(effect)},
    jump:time=>{now=time},
  };
  return h;
}
function expo(h) {
  const c = h.context;
  const socket = load(c,path.m+'chatSocket.ts',{
    'expo-crypto':c.crypto,'../api/config':base,
    '../api/client':{getAuthenticatedAccessToken:async()=>true},
    '../auth/tokenStore':{subscribeAccessTokenChanges:()=>noop},
    '../diagnostics/perfProbes':{noteRealtimeEvent:noop},
  });
  const state = load(c,path.m+'chatState.ts',{'./chatModels':load(c,path.m+'chatModels.ts')});
  const {chatSocket:s} = socket;
  load(c,path.app+'AppLifecycle.tsx',{
    react:h.react,'react-native':{AppState:{addEventListener:(_,cb)=>{h.change=cb;return {remove:noop}}}},
    'expo-router':{usePathname:()=>'/chat'}, 'expo-notifications':{setNotificationHandler:noop},
    '../auth/AuthContext':auth,'../chat/chatSocket':socket,'../chat/chatActiveConversation':{},
    '../notifications/nativePush':{syncNativePushToken:noop},
    '../notifications/notificationBadge':{reconcileNativeBadge:noop},
    '../notifications/notificationActions':{},'../notifications/notificationBackgroundTask':{},
    '../notifications/notificationNavigation':{},'../auth/pendingLogoutCleanup':{runPendingLogoutCleanup:noop},
    '../auth/pendingBiometricRevocation':{runPendingBiometricRevocation:noop},
    '../offline/offlineCommandQueue':{drainOfflineCommandQueue:noop},
    '../offline/nativeOfflineBackgroundRefresh':{refreshStaleNativeOfflineData:noop},
    '../offline/nativeReadCacheRefresh':{refreshNativeReadCaches:noop},
    '../realtime/hubRealtimeSocket':{hubRealtimeSocket:{suspend:noop,resume:noop}},
    './mobileBackgroundSync':{syncPendingNotificationReplies:noop},
  }).AppLifecycle();
  // Only the two effects owning chat connect and AppState, never the push effects.
  const clean = h.effects.slice(-2).map(effect=>effect());
  s.subscribeInbox();
  s.on('status', status=>{
    if (status==='connected') { s.subscribeInbox(); s.subscribeConversation('c'); }
  });
  h.rows = []; let items=[{id:'c',unread_count:0}];
  const inbox = env=>{items=state.applyConversationEnvelope(items,env,1,null).items};
  s.on('chat.message.created',env=>{
    inbox(env);
    h.rows=state.mergeMessages(h.rows,state.messageFromEnvelope(env),1);
  });
  s.on('chat.message.updated',inbox);
  h.preview=()=>items[0];
  h.stop=()=>clean.forEach(fn=>fn());
  h.s=s;
}
async function desktop(h) {
  const c=h.context;
  h.win.chrome={webview:{
    addEventListener:(_,cb)=>{h.receive=data=>cb({data})},
    postMessage:msg=>{
      assert.equal(msg.type,'desktop.ready');
      h.receive({type:'desktop.hostReady',version:1,capabilities:{notifications:false}});
    },
  }};
  const policy=load(c,path.w+'desktopLifecyclePolicy.js');
  const bridge=load(c,path.w+'desktopBridge.js',{'./desktopLifecyclePolicy':policy});
  assert(await bridge.initializeDesktopBridge());
  const api={authAPI:{refresh:async()=>{h.refreshes++}}};
  const lc=load(c,path.w+'desktopLifecycle.js',{
    './desktopLifecyclePolicy':policy,'./desktopBridge':bridge,'../api/auth':api,
  });
  const flags={CHAT_FEATURE_ENABLED:true,CHAT_WS_ENABLED:true}, debug={emitAgentDebugLog:noop};
  const socket=load(c,path.w+'chatSocket.js',{
    '../api/http':base,'../api/chatWsAuth':{},'../components/chat/chatStructuredContent':{},
    './chatFeature':flags,'./debugClientLog':debug,'./swrCache':{invalidateSWRCacheByPrefix:noop},
  });
  const ack=load(c,path.w+'chat/chatSendAck.js',{'./chatRevision':load(c,path.w+'chat/chatRevision.js')});
  const thread=load(c,path.thread+'chatThreadMessages.js',{'../../lib/chat/chatSendAck':ack});
  const merge=load(c,path.thread+'chatThreadMessageMerge.js',{'./chatThreadMessages':thread});
  load(c,path.boot+'ChatSocketBootstrap.jsx',{
    react:h.react,'../../contexts/AuthContext':auth,'../../api/auth':api,'../../lib/chatFeature':flags,
    '../../lib/debugClientLog':debug,'../../lib/chatSocket':socket,'../../lib/desktopLifecycle':lc,
    '../../lib/chatDesktopClientState':{startChatDesktopClientStateReporting:()=>noop},
  }).default();
  const clean=h.effects.map(effect=>effect());
  h.refreshes=0; h.cycles=0;
  h.win.addEventListener(lc.DESKTOP_LIFECYCLE_RECOVERY_EVENT,()=>h.cycles++);
  const dispose=lc.startDesktopLifecycleRecovery({isAuthenticated:()=>true});
  h.s=socket.chatSocket;
  h.rows=[];
  h.win.addEventListener(socket.CHAT_SOCKET_MESSAGE_CREATED_EVENT,ev=>{
    h.rows=merge.upsertThreadMessagesInList(h.rows,ev.detail.payload,{activeConversationId:'c'});
  });
  h.preview=row=>socket.mergeInboxPreviewsIntoConversations([row])[0];
  h.stop=()=>{dispose();clean.forEach(fn=>fn())};
}
const frame = seq => ({type:'chat.message.created',conversation_id:'c',payload:{
  id:`m${seq}`,conversation_id:'c',conversation_seq:seq,sender_user_id:2,body:`body${seq}`,
  created_at:new Date(start+seq*1000).toISOString(), kind:'text', is_own:false,
}});
async function simulate(client,kind,gap,index) {
  const mobile=client==='Expo', sleep=kind==='resume';
  const h=harness(Math.imul(index+1,2654435761));
  if (mobile) expo(h); else await desktop(h);
  const {s,sockets}=h;
  s.subscribeConversation('c');
  await s.watchPresence([2,3]);
  const down=start+6000, up=down+gap;
  await h.until(down);
  assert.equal(sockets.length,1);
  const old=sockets[0], stale=old.onmessage;
  assert.equal(old.readyState,1);
  h.online=up;
  if (sleep) {
    old.dead=true;
    if (mobile) h.change('background');
    else h.jump(up); // OS sleep: no renderer ticks.
  } else old.drop();
  await h.until(up);
  if (mobile && sleep) { h.change('active'); h.change('active'); }
  if (!mobile) {
    // WebView online and shell recovery have separate sources; debounce belongs to C#.
    if (!sleep) h.win.dispatchEvent(new Event('online'));
    await h.until(up+2000);
    const sample=samples[kind+'0'];
    const signal={...sample,occurredUtc:new Date(up+2000).toISOString().replace(/\.\d+Z/,'Z')};
    for (let i=0;i<100;i++) h.receive(signal);
  }
  await h.until(up+90000);
  const ws=sockets.at(-1);
  assert.notEqual(old,ws);
  assert.equal(sockets.filter(x=>x.readyState!==3).length,1);
  assert.equal(ws.readyState,1);
  assert.equal(mobile?s.getStatus():s.getConnectionState(),'connected');
  const reopened=sockets.slice(1).filter(x=>x.opened);
  for (const x of reopened) {
    const commands=type=>x.sent.filter(cmd=>cmd.type==='chat.'+type);
    assert.equal(commands('subscribe_inbox').length,1);
    assert.deepEqual(commands('subscribe_conversation').map(cmd=>cmd.conversation_id),['c']);
    assert.deepEqual(commands('watch_presence').map(cmd=>cmd.payload.user_ids),[[2,3]]);
  }
  stale({data:JSON.stringify(frame(999))});
  assert.equal(h.rows.length,0);
  // Two deliveries, then late replay backwards. Assert actual merge output, not event counts.
  for (let i=1;i<=32;i++) { ws.input(frame(i));ws.input(frame(i)); }
  for (let i=31;i>=1;i--) ws.input(frame(i));
  const order=Array.from({length:32},(_,i)=>mobile?32-i:i+1);
  assert.deepEqual(Array.from(h.rows,x=>x.conversation_seq),order);
  const current={id:'c',last_message_at:frame(32).payload.created_at,last_message_preview:'edited',unread_count:32};
  const late=h.preview({id:'c',last_message_at:frame(1).payload.created_at}).last_message_preview;
  const edit=frame(32);
  edit.type='chat.message.updated'; edit.payload.body='edited'; edit.payload.edited_at=new Date(up+90000).toISOString();
  ws.input(edit);
  const before=h.preview(current).last_message_preview;
  ws.input(frame(32));
  const after=h.preview(current);
  assert.equal(after.unread_count,32);
  if (!mobile) {
    assert.equal(h.cycles,1);
    const command=s.markRead('c','m32');
    await h.until(up+90010); await command;
    assert.equal(s.pendingRequests.size+s.messageQueue.length+s.pendingConversationSubscriptions.size,0);
  }
  const count=sockets.length;
  await h.until(up+180000);
  assert.equal(sockets.length,count);
  assert.equal(h.timers.size,1);
  assert(ws.sent.some(cmd=>cmd.type==='chat.ping'));
  assert.equal(mobile?s.getStatus():s.getConnectionState(),'connected');
  h.stop();
  assert.equal(h.timers.size,0);
  assert.equal(ws.readyState,3);
  return {first:reopened[0].opened-up, last:ws.opened-up, attempts:count-1, opens:reopened.length,
    late,before,after:after.last_message_preview,refreshes:h.refreshes};
}
async function controls() {
  // Same C# payload, actual age 119.250 vs 119.251 s. Only the wire timestamp is rounded.
  for (const delay of [119250,119251]) {
    const h=harness(1);
    await desktop(h);
    h.jump(start+2000+delay);
    h.receive(samples.resume120000);
    await settle();
    console.log('Delayed bridge precision',delay,'ms, JS cycles',h.cycles);
    h.stop();
  }
  // In-flight send on the old transport: a late ACK must not settle a new request.
  for (const recover of [false,true]) {
    const h=harness(2);
    await desktop(h);
    const sentAt=start+6000;
    await h.until(sentAt);
    const old=h.sockets[0], stale=old.onmessage;
    old.dead=true;
    let result='pending';
    const sent=h.s.sendMessage('c','offline test',{client_message_id:'local-1'})
      .then(()=>{result='ack'},e=>{result=e.message});
    const cmd=old.sent.at(-1);
    assert.equal(cmd.type,'chat.send_message');
    if (recover) {
      await h.until(sentAt+6900);
      h.receive({...samples.resume0,occurredUtc:new Date(sentAt+6900).toISOString().replace(/\.\d+Z/,'Z')});
      await h.until(sentAt+6950);
      stale({data:JSON.stringify({type:'chat.command.ok',request_id:cmd.request_id,payload:{}})});
      assert.equal(h.sockets.length,2);
      assert(!h.sockets[1].sent.some(x=>x.type==='chat.send_message'));
    }
    for (const dt of [7000,13924,13925]) {
      await h.until(sentAt+dt);
      console.log('Old send, recovery',recover,dt,'ms',result,'pending',h.s.pendingRequests.size);
    }
    await sent;
    assert.equal(h.s.pendingRequests.size,0);
    h.stop();
  }
  // A replay that follows an edit directly, without the reverse-order burst.
  for (const mobile of [true,false]) {
    const h=harness(3);
    if (mobile) expo(h); else await desktop(h);
    await h.until(start+6000);
    const ws=h.sockets[0], create=frame(1), edit=frame(1);
    edit.type='chat.message.updated'; edit.payload.body='edited';
    edit.payload.edited_at=new Date(start+3000).toISOString();
    const row={id:'c',last_message_at:create.payload.created_at,last_message_preview:'edited',unread_count:1};
    ws.input(create); ws.input(edit);
    const before=h.preview(row).last_message_preview;
    ws.input(create);
    const after=h.preview(row).last_message_preview;
    await h.until(start+606001);
    console.log(mobile?'Expo':'Desktop','edit / replay / after 600001 ms',before,after,h.preview(row).last_message_preview);
    h.stop();
  }
}
async function main() {
  await controls();
  if (process.env.P17_CONTROLS_ONLY==='1') return;
  for (const gap of [5000,30000,120000]) {
    const h=harness(1);
    await desktop(h);
    h.jump(start+2000+gap);
    h.receive(samples['resume'+gap]);
    await settle();
    console.log('Delayed bridge',gap,'ms, JS cycles',h.cycles);
    h.stop();
  }
  const N=100;
  const totals={};
  for (const client of ['Expo','Desktop']) for (const kind of ['network','resume']) for (const seconds of [5,30,120]) {
    const results=[];
    for (let i=0;i<N;i++) results.push(await simulate(client,kind,seconds*1000,i));
    const pct=field=>{
      const a=results.map(x=>x[field]).sort((a,b)=>a-b);
      return [50,95,99,100].map(p=>a[Math.ceil(p*N/100)-1]).join('/');
    };
    const bins=new Map();
    for (const r of results) {
      const bucket=Math.floor(r.last/1000);
      bins.set(bucket,1+(bins.get(bucket)||0));
      const key=[client,r.late,r.before,r.after].join(':');
      totals[key]=(totals[key]||0)+1;
    }
    const sum=f=>results.reduce((n,r)=>n+(r[f]||0),0);
    console.log(client,kind,seconds,'attempts/opens',sum('attempts'),sum('opens'),'first',pct('first'),
      'final',pct('last'),'peak final/1s',Math.max(...bins.values()),'refresh',sum('refreshes'));
  }
  console.log('Preview after reverse replay / edit / stale create',totals);
}
main().catch(e=>{console.error(e);process.exitCode=1});
'@ | node --permission --allow-fs-read=* -
if ($LASTEXITCODE) { throw "Node exited $LASTEXITCODE" }
