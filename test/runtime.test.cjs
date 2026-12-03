const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Runtime}=require('../src/runtime');const {MainCaller}=require('../src/main-caller');const {stopSession}=require('../src/lifecycle');
const A='111111111111111111',B='222222222222222222';
function run(fn){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-runtime-'));
 const clean=()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:50});
 let result;
 try{result=fn(dir);}catch(error){clean();throw error;}
 if(result?.then)return result.finally(clean);
 clean();
 return result;
}
function session(id){const mainCaller=new MainCaller(null);return{guild:{id,client:{isReady:()=>true},members:{cache:new Map()}},sessionId:'test-'+id,commandVoice:{id:'party1'},channels:[{id:'party1',name:'Party 1'}],createdChannels:[],count:1,mainCaller,dedicated:new Set(),additionalCallers:new Set(),audio:{stop(){},refreshTargets(){}},relays:[{client:{isReady:()=>true},connection:{state:{status:'ready'}}}],destroy(){this.startCancelled=true;return Promise.resolve();}};}
test('degraded transport retries under a lifecycle lock and preserves the current session binding',()=>run(async dir=>{
 const sessions=new Map(),runtime=new Runtime(sessions,{},{dataDir:dir});
 const current=session(A);current.degraded=true;current.paused=true;
 let release;
 let attempts=0;
 current.restart=async()=>{attempts++;await new Promise(resolve=>{release=resolve;});current.degraded=false;};
 sessions.set(A,current);
 const retry=runtime.retryDegraded(A,current);
 assert.equal(sessions.get(A).lifecycle,'restarting');
 await runtime.retryDegraded(A,current);
 release();
 await retry;
 assert.equal(attempts,1);
 assert.equal(sessions.get(A),current);
 assert.equal(current.sessionId,'test-'+A);
 assert.equal(current.paused,true);
}));
test('explicit end persists cleanup intent before removing the session and can keep the bridge',()=>run(async dir=>{
 const sessions=new Map(),r=new Runtime(sessions,{guilds:{cache:new Map()}},{dataDir:dir,insanityGuildId:A,allianceGuildId:B});
 const a=session(A),b=session(B);sessions.set(A,a);sessions.set(B,b);r.started(a);r.started(b);r.bridge.start(A);
 assert.throws(()=>stopSession(sessions,A,a.sessionId),/Choose Keep/);
 assert(sessions.get(A)===a);
 stopSession(sessions,A,a.sessionId,'keep');
 const pending=JSON.parse(fs.readFileSync(r.file));
 assert.equal(pending.sessions[A].phase,'cleanup-pending');
 await sessions.get(A).done;
 const saved=JSON.parse(fs.readFileSync(r.file));
 assert.equal(saved.sessions[A],undefined);assert(saved.sessions[B]);assert(saved.bridge.desired);
 r.bridge.end(B);
 const next=new Runtime(new Map(),{},{dataDir:dir,insanityGuildId:A,allianceGuildId:B});
 assert(!next.bridge.desired);assert(next.saved.sessions[B]);
}));
test('runtime preserves corrupt state under a new name instead of crashing or erasing it',()=>run(dir=>{const file=path.join(dir,'runtime.json');fs.writeFileSync(file,'{bad');const logs=[];const r=new Runtime(new Map(),{},{dataDir:dir,log:{error:m=>logs.push(m),warn:m=>logs.push(m)}});assert.deepEqual(r.saved.sessions,{});assert.equal(r.loadResult.kind,'corrupt');const kept=fs.readdirSync(dir).find(n=>n.startsWith('runtime.json.corrupt-'));assert(kept);assert.equal(fs.readFileSync(path.join(dir,kept),'utf8'),'{bad');assert(!fs.existsSync(file));assert(logs.some(l=>l.includes(kept)));}));
test('session changes persist without persisting transient swipe',()=>run(dir=>{const sessions=new Map(),r=new Runtime(sessions,{},{dataDir:dir,insanityGuildId:A,allianceGuildId:B});const a=session(A),b=session(B);sessions.set(A,a);sessions.set(B,b);r.started(a);r.started(b);r.bridge.start(A);r.bridge.configure(A,'swipe',{enabled:true});a.paused=true;a.onChanged();const saved=JSON.parse(fs.readFileSync(r.file));assert(saved.sessions[A].paused);assert.equal(saved.bridge.swipe,undefined);const next=new Runtime(new Map(),{},{dataDir:dir,insanityGuildId:A,allianceGuildId:B});assert.equal(next.bridge.swipe,false);assert(next.bridge.desired);}));

test('paused Bridge intent persists on disk and survives runtime reload without auto-resume',()=>run(dir=>{
 const config={dataDir:dir,insanityGuildId:A,allianceGuildId:B},sessions=new Map(),r=new Runtime(sessions,{},config);sessions.set(A,session(A));sessions.set(B,session(B));r.bridge.start(A);r.bridge.configure(A,'pause');
 const loaded=new Runtime(sessions,{},config);loaded.bridge.reconcile();assert.equal(loaded.bridge.state,'paused');assert.equal(loaded.saved.bridge.paused,true);assert(loaded.bridge.desired);
 loaded.bridge.end(B);const ended=new Runtime(sessions,{},config);ended.bridge.reconcile();assert.equal(ended.bridge.state,'off');assert(!ended.bridge.paused);assert(!ended.bridge.desired);
}));
test('runtime migration validates paused intent without changing its schema version',()=>{
 const {classify}=require('../src/runtime-state');const valid=classify({version:1,sessions:{},bridge:{desired:true,paused:true}});assert.equal(valid.state.bridge.paused,true);assert.equal(valid.state.version,1);
 const invalid=classify({version:1,sessions:{},bridge:{desired:true,paused:'false'}});assert.equal(invalid.state.bridge.paused,undefined);assert(invalid.notes.some(n=>n.includes('paused')));
});
