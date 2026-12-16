import { build } from 'esbuild';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';

const bundle = await build({ stdin: { contents: `
export {SyncEngine} from './src/sync/engine';
export {SyncState} from './src/sync/state';
export {ManifestManager} from './src/sync/manifest';
export {DeletionTracker} from './src/sync/deletions';
export {computeSyncPlan} from './src/sync/differ';
export {TFile} from 'obsidian';
export {SynologyClient} from './src/api/client';
export {normalizeRemoteFolder,normalizeSyncFolder,parseDsmVolumePath,remoteFilePath,resolveDsmTeamFolder,resolveRemoteSyncFolder} from './src/api/paths';
export {deleteRemoteAndWait,listRemoteFiles,readRemoteRecord} from './src/sync/remote-access';
export {diagnoseLockRead} from './src/sync/lock-diagnostics';
export {withRemoteDiagnostics} from './src/sync/remote-diagnostics';
export {normalizeMaxFileSizeMB} from './src/sync/validation';
export {default as enLocale} from './src/locales/en';
export {default as zhCnLocale} from './src/locales/zh-cn';
export {default as esLocale} from './src/locales/es';`, resolveDir: process.cwd() },
    bundle: true, format: 'esm', platform: 'node', write: false,
    plugins: [{ name: 'obsidian-double', setup(b) {
        b.onResolve({ filter: /^obsidian$/ }, () => ({ path: 'obsidian', namespace: 'mock' }));
        b.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({ contents: `
export class TFile { constructor(path, size, mtime) {this.path=path;this.name=path.split('/').pop();this.stat={size,mtime};} }
export class Notice { hide() {} }
export const getLanguage=()=> 'en';
export const requestUrl=(req)=>globalThis.mockRequest(req);` }));
    } }]
});
const {SyncEngine, SyncState, ManifestManager, DeletionTracker, computeSyncPlan, TFile, SynologyClient, normalizeRemoteFolder, normalizeSyncFolder, parseDsmVolumePath, remoteFilePath, resolveDsmTeamFolder, resolveRemoteSyncFolder, deleteRemoteAndWait, listRemoteFiles, readRemoteRecord, withRemoteDiagnostics, diagnoseLockRead, normalizeMaxFileSizeMB, enLocale, zhCnLocale, esLocale} = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
globalThis.crypto ??= webcrypto;
globalThis.window ??= {setTimeout};
Error.stackTraceLimit = 3;
const bytes = text => new TextEncoder().encode(text).buffer;
const text = buffer => new TextDecoder().decode(buffer);
const root = '/mydrive/test';
const hash = async buffer => Buffer.from(await crypto.subtle.digest('SHA-256',buffer)).toString('hex');
const json = value => bytes(JSON.stringify(value));

class Remote {
    files = new Map();
    folders = new Set(['/mydrive',root]);
    writes = [];
    fail = null;
    async ensureRemoteFolder(path) { this.folders.add(path); }
    async hasFile(path) { return this.files.has(path) || this.folders.has(path); }
    async createFolder(path, action) {
        if (await this.hasFile(path)) { if (action === 'stop') throw Error('exists'); return; }
        // No await between the final existence check and creation, just like an exclusive server create.
        if (this.folders.has(path)) throw Error('exists');
        this.folders.add(path);
        return {success:true};
    }
    async uploadFile(path, buffer) {
        this.fail?.('upload',path);
        if (this.folders.has(path)) throw Error('is directory');
        this.files.set(path,buffer.slice(0)); this.writes.push(path);
    }
    async downloadFile(path) { this.fail?.('download',path); if (!this.files.has(path)) throw Error('missing ' + path); return this.files.get(path).slice(0); }
    async deleteFile(path) {
        this.fail?.('delete',path);
        this.files.delete(path); this.folders.delete(path);
        for (const key of this.files.keys()) if (key.startsWith(path+'/')) this.files.delete(key);
    }
    async listFiles(path) {
        this.fail?.('list',path);
        const items = new Map();
        for (const key of [...this.files.keys(),...this.folders]) {
            if (!key.startsWith(path+'/')) continue;
            const rest=key.slice(path.length+1); const name=rest.split('/')[0];
            items.set(name,{name,path:path+'/'+name,isdir:rest.includes('/')||this.folders.has(key)});
        }
        return {data:{total:items.size,items:[...items.values()]}};
    }
    manifest() { return JSON.parse(text(this.files.get(root+'/.sync_manifest.json'))); }
}
function device(remote, initial = {}, saved) {
    const contents=new Map(); const files=new Map(); const storage=new Map(); let tick=0;
    const put=(path,value)=> { const buffer=typeof value === 'string'?bytes(value):value; contents.set(path,buffer); files.set(path,new TFile(path,buffer.byteLength,++tick)); };
    for (const [path,value] of Object.entries(initial)) put(path,value);
    if(saved) storage.set('plugin/sync_data.json',saved);
    const app={vault:{configDir:'.obsidian',getFiles:()=>[...files.values()],getAbstractFileByPath:path=>files.get(path)??null,
        readBinary:async file=>contents.get(file.path).slice(0),
        process:async(file,fn)=>{const value=fn(text(contents.get(file.path)));put(file.path,value);return value;},
        modifyBinary:async(file,b)=>put(file.path,b),createBinary:async(p,b)=>put(p,b),createFolder:async()=>{},
        adapter:{exists:async p=>storage.has(p),read:async p=>storage.get(p),write:async(p,v)=>storage.set(p,v)}},
        fileManager:{trashFile:async file=>{files.delete(file.path);contents.delete(file.path);}}};
    const tracker=new DeletionTracker(); const logs=[];
    const state=new SyncState(app,'plugin','target');
    const engine=signal=>new SyncEngine(app,remote,state,{addLog:async l=>logs.push(l),flush:async()=>{}},root,tracker,signal);
    return {app,put,contents,storage,tracker,state,logs,engine,
        remove(path){tracker.deleted(path);contents.delete(path);files.delete(path);},
        read:p=>text(contents.get(p)),sync:()=>engine().runSync(true)};
}
async function seed(remote, path, content) {
    const b=bytes(content); remote.files.set(root+'/'+path,b);
    const manifest=remote.files.has(root+'/.sync_manifest.json')?remote.manifest():{schemaVersion:1,files:{}};
    manifest.files[path]={rev:1,hash:await hash(b),size:b.byteLength,updatedBy:'seed',updatedAt:1};
    remote.files.set(root+'/.sync_manifest.json',json(manifest));
}
async function stable(d,r) {
    await d.sync();const before=JSON.stringify(r.manifest());const count=r.writes.filter(p=>!p.includes('/.sync_')).length;
    for(let i=0;i<3;i++) await d.sync();
    assert.equal(JSON.stringify(r.manifest()),before);
    assert.equal(r.writes.filter(p=>!p.includes('/.sync_')).length,count);
    for (const [path,entry] of Object.entries(r.manifest().files)) {
        if (!entry.deleted) assert.equal(await hash(r.files.get(root+'/'+path)),entry.hash);
    }
    const saved=JSON.parse(d.storage.get('plugin/sync_data.json'));
    for (const [path,entry] of Object.entries(saved.files)) assert.equal(await hash(d.contents.get(path)),entry.localHash);
}

test('empty device with copied current snapshot downloads all files',async()=>{
    const r=new Remote(); const a=device(r,{'a.md':'A','b.md':'B'});await a.sync();
    const b=device(r,{},a.storage.get('plugin/sync_data.json'));await b.sync();
    assert.equal(b.read('a.md'),'A');assert.equal(b.read('b.md'),'B');assert.equal(r.manifest().files['a.md'].deleted,undefined);
    await stable(b,r);
});
test('legacy snapshots never authorize remote deletion',async()=>{
    const r=new Remote();await seed(r,'a.md','A');const d=device(r,{},JSON.stringify({schemaVersion:1,deviceId:'copy',files:{'a.md':{}}}));await d.sync();assert.equal(d.read('a.md'),'A');
});
test('exclusive directory allows only one simultaneous writer',async()=>{
    const r=new Remote();const a=new ManifestManager(r,root),b=new ManifestManager(r,root);
    const results=await Promise.allSettled([a.acquireLock('same-device'),b.acquireLock('same-device')]);
    assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
    const owner=results[0].status==='fulfilled'?a:b;await owner.releaseLock('same-device');
});
test('lost ownership blocks manifest publication',async()=>{
    const r=new Remote();const m=new ManifestManager(r,root);await m.acquireLock('A');r.files.set(root+'/.sync_lock/owner.json',bytes('other'));
    await assert.rejects(m.uploadManifest({schemaVersion:1,files:{}},'A'));assert.equal(r.files.has(root+'/.sync_manifest.json'),false);
});
test('local deletion versus remote edit restores edited file and converges',async()=>{
    const r=new Remote();const a=device(r,{'a.md':'A'});await a.sync();a.remove('a.md');r.files.set(root+'/a.md',bytes('remote edit'));
    await a.sync();assert.equal(a.read('a.md'),'remote edit');assert.equal([...a.contents.keys()].length,1);await stable(a,r);
});
test('remote deletion versus local edit retains live edit',async()=>{
    const r=new Remote();const a=device(r,{'a.md':'A'});await a.sync();const b=device(r);await b.sync();a.remove('a.md');await a.sync();b.put('a.md','local edit');await b.sync();assert.equal(text(r.files.get(root+'/a.md')),'local edit');await stable(b,r);
});
test('different concurrent edits preserve both contents and converge',async()=>{
    const r=new Remote();const a=device(r,{'a.md':'A'});await a.sync();const b=device(r);await b.sync();a.put('a.md','edit A');b.put('a.md','edit B');await a.sync();await b.sync();await a.sync();
    assert.equal(a.read('a.md'),'edit B');assert.ok([...b.contents.values()].some(v=>text(v)==='edit A'));
    await stable(a,r);await stable(b,r);
});
test('normal remote-only edits do not generate conflict copies',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'A'});await d.sync();r.files.set(root+'/a.md',bytes('B'));await d.sync();assert.equal(d.read('a.md'),'B');assert.deepEqual([...d.contents.keys()],['a.md']);
});
test('failed deletion does not publish tombstone, replay recovers',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'A'});await d.sync();d.remove('a.md');r.fail=(op,p)=>{if(op==='delete'&&p===root+'/a.md')throw Error('permission');};
    await assert.rejects(d.sync(),/permission/);assert.equal(r.manifest().files['a.md'].deleted,undefined);assert.ok(r.files.has(root+'/.sync_pending.json'));
    r.fail=null;await d.sync();assert.equal(r.manifest().files['a.md'].deleted,true);assert.equal(r.files.has(root+'/a.md'),false);
});
test('file uploaded but manifest publication fails: replay before next plan',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'A'});await d.sync();d.put('a.md','B');r.fail=(op,p)=>{if(op==='upload'&&p.endsWith('.sync_manifest.json'))throw Error('network');};
    await assert.rejects(d.sync(),/network/);assert.equal(text(r.files.get(root+'/a.md')),'B');assert.notEqual(r.manifest().files['a.md'].hash,await hash(bytes('B')));
    r.fail=null;await d.sync();assert.equal(r.manifest().files['a.md'].hash,await hash(bytes('B')));await stable(d,r);
});
test('disk save failure propagates and retry is idempotent',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'A'});const write=d.app.vault.adapter.write;d.app.vault.adapter.write=async()=>{throw Error('disk full');};await assert.rejects(d.sync(),/disk full/);d.app.vault.adapter.write=write;await stable(d,r);
});
test('corrupt or unsupported manifest fails closed',async()=>{
    const r=new Remote();r.files.set(root+'/.sync_manifest.json',json({schemaVersion:99,files:{}}));const d=device(r,{'a.md':'A'});await assert.rejects(d.sync());assert.equal(r.files.has(root+'/a.md'),false);
});
test('listing failure prevents partial plans and deletions',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'A'});await d.sync();d.remove('a.md');r.fail=(op)=>{if(op==='list')throw Error('permission');};await assert.rejects(d.sync());assert.ok(r.files.has(root+'/a.md'));
});
test('force upload never removes remote-only files; force download preserves local-only files',async()=>{
    const r=new Remote();await seed(r,'remote.md','R');const d=device(r,{'local.md':'L'});await d.engine().forceUpload();assert.ok(r.files.has(root+'/remote.md'));
    d.put('only-local.md','local');await d.engine().forceDownload();assert.equal(d.read('only-local.md'),'local');assert.equal(d.read('remote.md'),'R');
});
test('rebuild compares actual bytes rather than declaring equal by path',async()=>{
    const r=new Remote();await seed(r,'a.md','R');const d=device(r,{'a.md':'L'});await d.engine().rebuildSyncState();assert.equal(text(r.files.get(root+'/a.md')),'L');assert.ok([...d.contents.values()].some(v=>text(v)==='R'));await stable(d,r);
});
test('remote tombstones are never aged away',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'A'});await d.sync();d.remove('a.md');await d.sync();const manifest=r.manifest();manifest.files['a.md'].deletedAt=1;r.files.set(root+'/.sync_manifest.json',json(manifest));await d.sync();assert.equal(r.manifest().files['a.md'].deleted,true);
});
test('bulk observed deletions are blocked before mutation',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'A','b.md':'B'});await d.sync();d.remove('a.md');d.remove('b.md');await assert.rejects(d.sync(),/Bulk deletion/);assert.ok(r.files.has(root+'/a.md'));assert.ok(r.files.has(root+'/b.md'));
});
test('decision default never trusts mere absence',()=>{
    const entry={hash:'a'.repeat(64),rev:1};const snap={localHash:entry.hash,syncedRev:1};
    const plan=computeSyncPlan(new Map(),new Map([['a.md',snap]]),new Map([['a.md',entry]]));assert.equal(plan.deletionsRemote.size,0);assert.ok(plan.downloads.has('a.md'));
});

test('quick sync refuses to overwrite a remote edit outside the protocol',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'A'});await d.sync();d.put('a.md','local');r.files.set(root+'/a.md',bytes('external'));
    await assert.rejects(d.engine().runSync(false));assert.equal(text(r.files.get(root+'/a.md')),'external');await d.sync();assert.ok([...d.contents.values()].some(v=>text(v)==='external'));
});
test('quick sync consumes another device committed revision',async()=>{
    const r=new Remote();const a=device(r,{'a.md':'A'});await a.sync();const b=device(r);await b.sync();a.put('a.md','B');await a.engine().runSync(false);await b.engine().runSync(false);assert.equal(b.read('a.md'),'B');
});
test('upload hash tracks actual bytes even when mtime does not change',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'A'});await d.sync();const file=d.app.vault.getAbstractFileByPath('a.md');const oldTime=file.stat.mtime;d.put('a.md','B');d.app.vault.getAbstractFileByPath('a.md').stat.mtime=oldTime;await d.sync();assert.equal(r.manifest().files['a.md'].hash,await hash(bytes('B')));
});
test('editing locally during a planned download aborts without overwrite',async()=>{
    const r=new Remote();const a=device(r,{'a.md':'A'});await a.sync();const b=device(r);await b.sync();a.put('a.md','remote');await a.sync();
    const original=r.downloadFile.bind(r);let once=true;r.downloadFile=async p=>{if(p===root+'/a.md'&&once){once=false;b.put('a.md','unsaved latest');}return original(p);};
    await assert.rejects(b.engine().runSync(false));assert.equal(b.read('a.md'),'unsaved latest');
});
test('pending journal survives failure before content write and replays next time',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'A'});r.fail=(op,p)=>{if(op==='upload'&&p===root+'/a.md')throw Error('disconnect');};await assert.rejects(d.sync());assert.ok(r.files.has(root+'/.sync_pending.json'));assert.equal(r.files.has(root+'/a.md'),false);r.fail=null;await d.sync();assert.equal(text(r.files.get(root+'/a.md')),'A');await stable(d,r);
});
test('unknown local content against a tombstone is preserved once without revival',async()=>{
    const r=new Remote();const a=device(r,{'a.md':'A'});await a.sync();a.remove('a.md');await a.sync();const b=device(r,{'a.md':'old offline copy'});await b.sync();assert.equal(b.contents.has('a.md'),false);assert.ok([...b.contents.values()].some(v=>text(v)==='old offline copy'));await stable(b,r);assert.equal(r.manifest().files['a.md'].deleted,true);
});
test('foreign target snapshots are discarded',async()=>{
    const r=new Remote();const a=device(r,{'a.md':'A'});await a.sync();const state=JSON.parse(a.storage.get('plugin/sync_data.json'));state.target='another NAS';const b=device(r,{},JSON.stringify(state));await b.sync();assert.equal(b.read('a.md'),'A');
});
function response(value,status=200){const body=JSON.stringify(value);return {status,text:body,json:value,headers:{},arrayBuffer:bytes(body)};}
test('API HTTP 200 business errors reject deletion',async()=>{
    globalThis.mockRequest=async()=>response({success:false,error:{code:1000}});
    await assert.rejects(new SynologyClient('https://nas.test','user').deleteFile('/mydrive/a.md'),/1000/);
});
test('exclusive create sends stop and requires an acknowledged response',async()=>{
    let request;globalThis.mockRequest=async req=>{request=req;return response({success:true});};
    assert.deepEqual(await new SynologyClient('https://nas.test','user').createFolder('/mydrive/.sync_lock','stop'),{success:true});
    assert.equal(new URL(request.url).searchParams.get('conflict_action'),'stop');
});
test('API listing collects multiple pages',async()=>{
    const offsets=[];globalThis.mockRequest=async req=>{const offset=Number(new URL(req.url).searchParams.get('offset'));offsets.push(offset);return response({success:true,data:{items:offset===0?Array.from({length:200},(_,i)=>({name:String(i)})):[{name:'last'}],has_more:offset===0}});};
    const result=await new SynologyClient('https://nas.test','user').listFiles('/mydrive/test');assert.equal(result.data.items.length,201);assert.deepEqual(offsets,[0,200]);
});
test('API invalid list cannot imply missing metadata',async()=>{
    globalThis.mockRequest=async()=>response({success:true,data:{}});
    await assert.rejects(listRemoteFiles(new SynologyClient('https://nas.test','user'),'/mydrive/test'));
});

test('third device joins after conflicting edits and all devices converge',async()=>{
    const r=new Remote();const a=device(r,{'folder/note.md':'initial'});await a.sync();const b=device(r);await b.sync();a.put('folder/note.md','A');b.put('folder/note.md','B');await a.sync();await b.sync();const c=device(r);await c.sync();await a.sync();for(const d of [a,b,c])await stable(d,r);assert.equal(a.read('folder/note.md'),b.read('folder/note.md'));assert.equal(b.read('folder/note.md'),c.read('folder/note.md'));
});
test('one hundred copied snapshots on empty device authorize zero deletions',async()=>{
    const r=new Remote();const initial=Object.fromEntries(Array.from({length:100},(_,i)=>[`${i}.md`,`note ${i}`]));const a=device(r,initial);await a.sync();const b=device(r,{},a.storage.get('plugin/sync_data.json'));await b.sync();assert.equal(b.contents.size,100);assert.equal(Object.values(r.manifest().files).filter(v=>v.deleted).length,0);
});
test('corrupted pending payload fails closed without publishing content',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'A'});r.fail=(op,p)=>{if(op==='upload'&&p===root+'/a.md')throw Error('disconnect');};await assert.rejects(d.sync());r.fail=null;r.files.set(root+'/.sync_pending_data',bytes('corrupted'));await assert.rejects(d.sync());assert.equal(r.files.has(root+'/a.md'),false);assert.ok(r.files.has(root+'/.sync_pending.json'));
});
test('failure removing committed journal retries without increasing revision',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'A'});r.fail=(op,p)=>{if(op==='delete'&&p.endsWith('.sync_pending.json'))throw Error('network');};await assert.rejects(d.sync());const rev=r.manifest().files['a.md'].rev;r.fail=null;await d.sync();assert.equal(r.manifest().files['a.md'].rev,rev);await stable(d,r);
});
test('existing conflicting recovery path is never overwritten',async()=>{
    const r=new Remote();await seed(r,'a.md','remote');const copy=`a (Conflict ${await hash(bytes('remote'))}).md`;const d=device(r,{'a.md':'local',[copy]:'different content'});await assert.rejects(d.sync());assert.equal(d.read(copy),'different content');assert.equal(text(r.files.get(root+'/a.md')),'remote');
});
test('another device cannot start during a held write and succeeds afterwards',async()=>{
    const r=new Remote();const a=device(r,{'a.md':'A'});const b=device(r);const m=new ManifestManager(r,root);await m.acquireLock('A');await assert.rejects(b.sync());await m.releaseLock('A');await a.sync();await b.sync();assert.equal(b.read('a.md'),'A');
});

test('text edit immediately before atomic replacement is preserved',async()=>{
    const r=new Remote();const a=device(r,{'a.md':'A'});await a.sync();const b=device(r);await b.sync();a.put('a.md','remote');await a.sync();
    const original=b.app.vault.process;b.app.vault.process=async(file,fn)=>{b.put(file.path,'latest typing');return original(file,fn);};
    await assert.rejects(b.engine().runSync(false));assert.equal(b.read('a.md'),'latest typing');
});

test('explicit Drive roots and ID-system folders are not prefixed twice',()=>{
    for(const path of ['/mydrive','/mydrive/','/team-folders/team','/views/123','/volumes/home/Drive','id:123','link:abc']) {
        assert.equal(normalizeRemoteFolder(path),path.replace(/\/$/,''));
        if (/^(id:|link:)/.test(path)) assert.throws(()=>remoteFilePath(path,'note.md'));
        else assert.equal(remoteFilePath(path,'note.md'),path.replace(/\/$/,'')+'/note.md');
    }
    assert.equal(normalizeRemoteFolder('/Notes'),'/mydrive/Notes');
    assert.equal(remoteFilePath('/mydrive','note.md'),'/mydrive/note.md');
});
test('DSM volume paths resolve to a Team Folder and are not listed',async()=>{
    assert.deepEqual(parseDsmVolumePath('/volume1/obsidian'),{share:'obsidian',rest:''});
    assert.deepEqual(parseDsmVolumePath('/volume1/obsidian/notes'),{share:'obsidian',rest:'/notes'});
    assert.deepEqual(parseDsmVolumePath('volume1/obsidian'),{share:'obsidian',rest:''});
    assert.deepEqual(parseDsmVolumePath('/volumeUSB1/obsidian/notes'),{share:'obsidian',rest:'/notes'});
    assert.deepEqual(parseDsmVolumePath('volumeSATA2/obsidian'),{share:'obsidian',rest:''});
    assert.equal(parseDsmVolumePath('/Volume1/obsidian'),null);
    for (const path of ['/ObsidianSync','/mydrive/volume1/obsidian','/volumes/volume1/obsidian','/team-folders/obsidian','/views/shared','id:1','link:abc','']) assert.equal(parseDsmVolumePath(path),null);
    assert.equal(normalizeRemoteFolder(''),'/mydrive');
    assert.equal(normalizeRemoteFolder('/ObsidianSync'),'/mydrive/ObsidianSync');
    assert.equal(normalizeRemoteFolder('ObsidianSync'),'/mydrive/ObsidianSync');
    assert.equal(normalizeRemoteFolder('/mydrive/volume1/obsidian'),'/mydrive/volume1/obsidian');
    assert.equal(normalizeRemoteFolder('/volumes/volume1/obsidian'),'/volumes/volume1/obsidian');
    assert.equal(normalizeRemoteFolder('/team-folders/obsidian'),'/team-folders/obsidian');
    assert.equal(normalizeRemoteFolder('/volume1/obsidian'),'/volume1/obsidian');
    assert.equal(resolveDsmTeamFolder('/volume1/obsidian',[{name:'obsidian'}]),'/team-folders/obsidian');
    assert.equal(resolveDsmTeamFolder('/volume1/obsidian/notes',[{name:'obsidian'}]),'/team-folders/obsidian/notes');
    assert.equal(await resolveRemoteSyncFolder('/volume1/obsidian',{async getTeamFolders(){return {success:true,data:{items:[{name:'obsidian'}]}};}}),'/team-folders/obsidian');
    let lists=0;
    const client={async getTeamFolders(){return [];},async listFiles(){lists++;}};
    await assert.rejects(resolveRemoteSyncFolder('/volume1/obsidian',client),error=>{
        assert.match(error.message,/obsidian/);
        assert.match(error.message,/Synology Drive Admin Console → Team Folder/);
        assert.doesNotMatch(error.message,/Control Panel/);
        return true;
    });
    assert.equal(lists,0);
    assert.throws(()=>normalizeSyncFolder('/volume1/obsidian'),/Team Folder/);
    for (const bad of [{success:false,error:{code:120}}, null, {}, {success:true,data:{}}, {success:true,data:{items:'bad'}}]) {
        await assert.rejects(resolveRemoteSyncFolder('/volume1/obsidian',{async getTeamFolders(){return bad;}}),/invalid response/i);
    }
    let teamCalls=0;
    await assert.rejects(resolveRemoteSyncFolder('/volume1/obsidian/../secret',{async getTeamFolders(){teamCalls++;return [];}}),/invalid response/i);
    assert.equal(teamCalls,0);
});
test('legacy metadata contract returns null for code 1003',async()=>{
    globalThis.mockRequest=async()=>response({success:false,error:{code:1003}});
    assert.equal(await new SynologyClient('https://nas.test','user').getMetadata('/mydrive/note.md'),null);
});
test('list code 1003 reports the requested path without speculative retries',async()=>{
    let calls=0;globalThis.mockRequest=async()=>{calls++;return response({success:false,error:{code:1003}});};
    await assert.rejects(listRemoteFiles(new SynologyClient('https://nas.test','user'),'/mydrive/Notes'),/Notes.*1003/);
    assert.equal(calls,1);
});
test('v2 type dir entries recurse without downloading directories',async()=>{
    const r=new Remote();await seed(r,'folder/a.md','A');const original=r.listFiles.bind(r);
    r.listFiles=async path=>{const res=await original(path);return {success:true,data:{total:res.data.items.length,items:res.data.items.map(({isdir,...item})=>({...item,type:isdir?'dir':'file'}))}};};
    const d=device(r);await d.sync();assert.equal(d.read('folder/a.md'),'A');
});

test('documented total ends listing at an exact page boundary',async()=>{
    const offsets=[];globalThis.mockRequest=async req=>{
        const offset=Number(new URL(req.url).searchParams.get('offset'));offsets.push(offset);
        return response({success:true,data:{total:200,items:Array.from({length:200},(_,i)=>({name:String(i),type:'file'}))}});
    };
    const result=await new SynologyClient('https://nas.test','user').listFiles('/mydrive/Notes');
    assert.equal(result.data.items.length,200);assert.deepEqual(offsets,[0]);
});
test('listRemoteFiles returns every name when a stable total needs a second page',async()=>{
    const names=Array.from({length:201},(_,i)=>String(i));const offsets=[];
    globalThis.mockRequest=async req=>{
        const query=new URL(req.url).searchParams;const offset=Number(query.get('offset'));const body=JSON.parse(req.body);offsets.push(offset);
        assert.equal(query.get('limit'),'200');assert.equal(query.get('sort_by'),'name');assert.equal(query.get('sort_direction'),'asc');
        assert.deepEqual(body,{offset,limit:200});
        return response({success:true,data:{total:names.length,items:names.slice(offset,offset+200).map(name=>({name,type:'file'}))}});
    };
    const items=await listRemoteFiles(new SynologyClient('https://nas.test','user'),'/team-folders/share/notes');
    assert.deepEqual(items.map(item=>item.name),names);assert.deepEqual(offsets,[0,200]);
});
test('listRemoteFiles rejects a has_more listing that omits total',async()=>{
    globalThis.mockRequest=async req=>{const offset=Number(new URL(req.url).searchParams.get('offset'));return response({success:true,data:{items:offset===0?Array.from({length:200},(_,i)=>({name:String(i)})):[{name:'last'}],has_more:offset===0}});};
    await assert.rejects(listRemoteFiles(new SynologyClient('https://nas.test','user'),'/mydrive/Notes'),/invalid response/);
});
test('sync boundary rejects a partial result without changing legacy API pagination',async()=>{
    globalThis.mockRequest=async()=>response({success:true,data:{total:3,items:[{name:'A',type:'file'}]}});
    await assert.rejects(listRemoteFiles(new SynologyClient('https://nas.test','user'),'/mydrive/Notes'));
});
test('sync boundary rejects an empty incomplete listing',async()=>{
    globalThis.mockRequest=async()=>response({success:true,data:{total:2,items:[]}});
    await assert.rejects(listRemoteFiles(new SynologyClient('https://nas.test','user'),'/mydrive/Notes'));
});
test('metadata request and fields match the repository API documentation example',async()=>{
    const fixture=JSON.parse(readFileSync(new URL('./fixtures/drive-v2-metadata.json',import.meta.url),'utf8'));
    let request;globalThis.mockRequest=async req=>{request=req;return response(fixture);};
    const result=await new SynologyClient('https://nas.test','user').getMetadata('/mydrive/123');
    const url=new URL(request.url);
    assert.equal(request.method,'GET');assert.equal(url.pathname,'/api/SynologyDrive/default/v2/files');
    assert.equal(url.searchParams.get('path'),'/mydrive/123');
    assert.equal(result.data.type,'dir');assert.equal(result.data.display_path,'/mydrive/123');
    assert.equal(result.data.modified_time,1728375733);assert.equal(result.data.version_id,'3028');
});
test('list request consumes the unmodified repository API documentation example',async()=>{
    const fixture=JSON.parse(readFileSync(new URL('./fixtures/drive-v2-list.json',import.meta.url),'utf8'));
    const requests=[];globalThis.mockRequest=async req=>{requests.push(req);return response(fixture);};
    const result=await new SynologyClient('https://nas.test','user').listFiles('/mydrive/123');
    assert.equal(requests.length,1);const request=requests[0];const url=new URL(request.url);
    assert.equal(request.method,'POST');assert.equal(url.pathname,'/api/SynologyDrive/default/v2/files/list');
    assert.equal(url.searchParams.get('path'),'/mydrive/123');assert.equal(url.searchParams.get('offset'),'0');
    assert.equal(url.searchParams.get('limit'),'200');assert.equal(url.searchParams.get('sort_by'),'name');
    assert.equal(url.searchParams.get('sort_direction'),'asc');assert.deepEqual(JSON.parse(request.body),{offset:0,limit:200});
    assert.equal(result.data.total,2);assert.equal(result.data.items.length,2);
    assert.equal(result.data.items[0].type,'file');assert.equal(result.data.items[0].path,'/123/2.jpg');
});

test('existing manifest is read without a directory listing',async()=>{
    const r=new Remote();await seed(r,'a.md','A');r.listFiles=async()=>{throw Error('API Error Code: 1003');};
    const manager=new ManifestManager(r,root);assert.equal((await manager.downloadManifest()).files['a.md'].hash,await hash(bytes('A')));
});
test('exclusive lock acquisition no longer requires directory enumeration',async()=>{
    const r=new Remote();const list=r.listFiles.bind(r);r.listFiles=async()=>{throw Error('API Error Code: 1003');};
    const manager=new ManifestManager(r,root);await manager.acquireLock('A');
    r.listFiles=list;await manager.releaseLock('A');
});
test('failed optional-record read is not converted to an empty manifest',async()=>{
    const r=new Remote();r.listFiles=async()=>{throw Error('API Error Code: 1003');};
    await assert.rejects(readRemoteRecord(r,root+'/.sync_pending.json'),/\.sync_pending\.json.*1003/);
});

test('new nested upload creates its parent before the sync existence check',async()=>{
    const r=new Remote();const original=r.listFiles.bind(r);
    r.listFiles=async path=>{if(!r.folders.has(path))throw Error('API Error Code: 1003');return original(path);};
    const d=device(r,{'new/sub/a.md':'A'});await d.sync();assert.equal(text(r.files.get(root+'/new/sub/a.md')),'A');
});

test('HTTP 400 during lock creation names the operation and path once',async()=>{
    const r=new Remote();r.createFolder=async()=>{throw Error('HTTP 400: HTTP 400');};
    await assert.rejects(device(r).sync(),error=>{
        assert.match(error.message,/create sync lock/);assert.match(error.message,/\/mydrive\/test\/\.sync_lock/);
        assert.equal(error.message.match(/HTTP 400/g).length,1);return true;
    });
});
test('lock cleanup failure never masks the primary sync failure',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'A'});await d.sync();d.put('a.md','B');
    r.fail=(operation,path)=>{
        if(operation==='upload'&&path===root+'/a.md')throw Error('primary upload failure');
        if(operation==='delete'&&path===root+'/.sync_lock')throw Error('HTTP 400: HTTP 400');
    };
    await assert.rejects(d.sync(),/primary upload failure/);
    assert.ok(d.logs.some(log=>log.details?.includes('primary upload failure')));
    assert.ok(d.logs.some(log=>log.details?.includes('HTTP 400')));
});
test('cleanup failure after successful sync is still reported',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'A'});
    r.fail=(operation,path)=>{if(operation==='delete'&&path===root+'/.sync_lock')throw Error('HTTP 400: HTTP 400');};
    await assert.rejects(d.sync(),/delete remote entry.*\.sync_lock.*HTTP 400/);
});
test('diagnostics preserve API arguments and original failure without extra requests',async()=>{
    const r=new Remote();const calls=[];const originalError=Error('HTTP 400: HTTP 400');
    r.createFolder=async(...args)=>{calls.push(args);throw originalError;};
    await assert.rejects(withRemoteDiagnostics(r).createFolder(root+'/.sync_lock','stop'),error=>{assert.equal(error.originalError,originalError);return true;});
    assert.deepEqual(calls,[[root+'/.sync_lock','stop']]);
});

test('lock verification recovers from a bare HTTP 400 without recreating its owner',async()=>{
    const r=new Remote();const m=new ManifestManager(withRemoteDiagnostics(r),root);await m.acquireLock('A');
    const writes=r.writes.length;let reads=0;
    r.fail=(operation,path)=>{if(operation==='download'&&path===root+'/.sync_lock/owner.json'&&++reads<3)throw Error('HTTP 400: HTTP 400');};
    await m.assertLock();assert.equal(reads,3);assert.equal(r.writes.length,writes);
});
test('persistent lock read failure retains the lock and blocks publication',async()=>{
    const r=new Remote();const m=new ManifestManager(withRemoteDiagnostics(r),root);await m.acquireLock('A');
    const original=Error('HTTP 400');let reads=0;
    r.fail=(operation)=>{if(operation==='download'){reads++;throw original;}};
    await assert.rejects(m.uploadManifest({schemaVersion:1,files:{}},'A'),error=>error.originalError.originalError===original && /owner.json is listed/.test(error.message));
    assert.equal(reads,3);assert.equal(r.files.has(root+'/.sync_manifest.json'),false);assert.equal(r.folders.has(root+'/.sync_lock'),true);
});
test('ownership mismatch after a retry still blocks publication',async()=>{
    const r=new Remote();const m=new ManifestManager(r,root);await m.acquireLock('A');let reads=0;
    r.fail=(operation)=>{if(operation==='download'&&++reads===1){r.files.set(root+'/.sync_lock/owner.json',bytes('other'));throw Error('HTTP 400');}};
    await assert.rejects(m.uploadManifest({schemaVersion:1,files:{}},'A'));
    assert.equal(reads,2);assert.equal(r.files.has(root+'/.sync_manifest.json'),false);
});
test('authentication and specific API errors are not retried by lock verification',async()=>{
    for(const message of ['HTTP 401: API Error Code: 1002','HTTP 400: API Error Code: 1003']){
        const r=new Remote();const m=new ManifestManager(withRemoteDiagnostics(r),root);await m.acquireLock('A');let reads=0;
        r.fail=(operation)=>{if(operation==='download'){reads++;throw Error(message);}};
        await assert.rejects(m.assertLock());assert.equal(reads,1);
    }
});
test('mid-transaction lock read HTTP 400 resumes and commits the uploaded content',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'A'});let pending=false;let failures=0;
    r.fail=(operation,path)=>{
        if(operation==='upload'&&path===root+'/.sync_pending_data')pending=true;
        if(pending&&operation==='download'&&path===root+'/.sync_lock/owner.json'&&failures===0){failures++;throw Error('HTTP 400');}
    };
    await d.sync();assert.equal(failures,1);assert.equal(text(r.files.get(root+'/a.md')),'A');
    assert.equal(r.manifest().files['a.md'].hash,await hash(bytes('A')));
    assert.equal(r.folders.has(root+'/.sync_lock'),false);assert.equal(r.files.has(root+'/.sync_pending.json'),false);
});
test('missing lock owner is reported without recreating any remote entry',async()=>{
    const r=new Remote();const original=Error('HTTP 400');
    const error=await diagnoseLockRead(r,root+'/.sync_lock/owner.json',original);
    assert.match(error.message,/owner.json is not listed/);assert.equal(error.originalError,original);assert.deepEqual(r.writes,[]);
});
test('failed lock listing reports unknown existence and retains both errors',async()=>{
    const r=new Remote();r.listFiles=async()=>{throw Error('API Error Code: 1003');};
    const error=await diagnoseLockRead(r,root+'/.sync_lock/owner.json',Error('HTTP 400'));
    assert.match(error.message,/HTTP 400/);assert.match(error.message,/unable to determine/);assert.match(error.message,/1003/);
});
test('partial lock listing cannot be reported as missing',async()=>{
    const r=new Remote();r.listFiles=async()=>({success:true,data:{total:1,items:[]}});
    const error=await diagnoseLockRead(r,root+'/.sync_lock/owner.json',Error('HTTP 400'));
    assert.match(error.message,/unable to determine/);
});

test('new and nested uploads preserve all remote contents when folder overwrite is destructive',async()=>{
    const r=new Remote();await seed(r,'remote.md','keep');
    const create=r.createFolder.bind(r);const calls=[];
    r.createFolder=async(path,action='overwrite')=>{
        calls.push([path,action]);
        if(action==='overwrite'&&r.folders.has(path))await r.deleteFile(path);
        return create(path,action);
    };
    // Model the legacy ensure helper faithfully: every ancestor is created with overwrite.
    r.ensureRemoteFolder=async path=>{
        const parts=path.split('/').filter(Boolean);let current='';
        for(const part of parts){current+='/'+part;if(current!=='/mydrive')await r.createFolder(current);}
    };
    const d=device(r,{'new.md':'new','sub/nested.md':'nested'});
    await d.sync();
    assert.equal(text(r.files.get(root+'/remote.md')),'keep');
    assert.equal(text(r.files.get(root+'/new.md')),'new');assert.equal(text(r.files.get(root+'/sub/nested.md')),'nested');
    assert.ok(calls.length>0);assert.ok(calls.every(([,action])=>action==='stop'));
    assert.equal(r.folders.has(root+'/.sync_lock'),false);
});
test('sync uploads disable the legacy overwrite-parents fallback',async()=>{
    const r=new Remote();let retryFlag;
    r.uploadFile=async(path,buffer,isRetry)=>{retryFlag=isRetry;throw Error('API Error Code: 1000');};
    await assert.rejects(withRemoteDiagnostics(r).uploadFile(root+'/a.md',bytes('A')),/1000/);
    assert.equal(retryFlag,true);
});
test('safe folder preparation does not replace a file or ignore an unreadable listing',async()=>{
    const r=new Remote();r.files.set(root+'/same',bytes('keep'));
    await assert.rejects(withRemoteDiagnostics(r).ensureRemoteFolder(root+'/same'));
    assert.equal(text(r.files.get(root+'/same')),'keep');
    r.listFiles=async()=>{throw Error('API Error Code: 1003');};
    await assert.rejects(withRemoteDiagnostics(r).ensureRemoteFolder(root),/1003/);
});

test('recovery refuses to overwrite a file edited after an interrupted upload',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'base'});await d.sync();d.put('a.md','planned');
    r.fail=(op,path)=>{if(op==='upload'&&path===root+'/a.md')throw Error('offline');};
    await assert.rejects(d.sync(),/offline/);r.fail=null;
    r.files.set(root+'/a.md',bytes('new remote edit'));
    await assert.rejects(d.sync(),/Recovery stopped/);
    assert.equal(text(r.files.get(root+'/a.md')),'new remote edit');
    assert.equal(d.read('a.md'),'planned');assert.ok(r.files.has(root+'/.sync_pending.json'));
});

test('recovery refuses to delete a remote edit made after an interrupted deletion',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'base'});await d.sync();d.remove('a.md');
    r.fail=(op,path)=>{if(op==='delete'&&path===root+'/a.md')throw Error('offline');};
    await assert.rejects(d.sync(),/offline/);r.fail=null;r.files.set(root+'/a.md',bytes('new remote edit'));
    await assert.rejects(d.sync(),/Recovery stopped/);
    assert.equal(text(r.files.get(root+'/a.md')),'new remote edit');
    assert.equal(r.manifest().files['a.md'].deleted,undefined);
});

test('already committed recovery needs no stale payload and does not rewrite contents',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'A'});
    r.fail=(op,path)=>{if(op==='delete'&&path.endsWith('.sync_pending.json'))throw Error('offline');};
    await assert.rejects(d.sync(),/offline/);r.fail=null;r.files.delete(root+'/.sync_pending_data');
    const count=r.writes.filter(p=>p===root+'/a.md').length;
    await d.sync();assert.equal(r.writes.filter(p=>p===root+'/a.md').length,count);
    assert.equal(r.files.has(root+'/.sync_pending.json'),false);await stable(d,r);
});

test('a stale journal cannot roll back a newer manifest entry',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'A','b.md':'B'});await d.sync();
    const stale=r.manifest();const b=bytes('new B');r.files.set(root+'/b.md',b);
    const current=r.manifest();current.files['b.md']={...current.files['b.md'],rev:2,hash:await hash(b),size:b.byteLength};
    r.files.set(root+'/.sync_manifest.json',json(current));
    r.files.set(root+'/.sync_pending.json',json({schemaVersion:2,path:'a.md',manifest:stale,previousHash:null}));
    await assert.rejects(d.sync(),/Recovery stopped/);
    assert.equal(r.manifest().files['b.md'].rev,2);assert.equal(text(r.files.get(root+'/b.md')),'new B');
});

test('deletion during state saving remains pending instead of being erased by the scan',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'A'});await d.sync();
    const write=d.app.vault.adapter.write;let deleted=false;
    d.app.vault.adapter.write=async(path,value)=>{await write(path,value);if(!deleted){deleted=true;d.remove('a.md');}};
    await d.sync();assert.ok(d.tracker.pending.has('a.md'));
    d.app.vault.adapter.write=write;await d.sync();assert.equal(r.manifest().files['a.md'].deleted,true);
});

test('cancelling an in-flight download preserves local bytes and releases the lock',async()=>{
    const r=new Remote();const a=device(r,{'a.md':'A'});await a.sync();const b=device(r);await b.sync();
    a.put('a.md','remote');await a.sync();const controller=new AbortController();
    const download=r.downloadFile.bind(r);r.downloadFile=async path=>{const result=await download(path);if(path===root+'/a.md')controller.abort();return result;};
    await assert.rejects(b.engine(controller.signal).runSync(false),/Sync stopped/);
    assert.equal(b.read('a.md'),'A');assert.equal(r.folders.has(root+'/.sync_lock'),false);
});

test('cancelling after staging an upload leaves a recoverable journal without later writes',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'A'});const controller=new AbortController();
    const upload=r.uploadFile.bind(r);r.uploadFile=async(path,buffer)=>{await upload(path,buffer);if(path.endsWith('.sync_pending.json'))controller.abort();};
    await assert.rejects(d.engine(controller.signal).runSync(true),/Sync stopped/);
    assert.equal(r.files.has(root+'/a.md'),false);assert.ok(r.files.has(root+'/.sync_pending.json'));
    assert.equal(r.folders.has(root+'/.sync_lock'),false);r.uploadFile=upload;await d.sync();assert.equal(text(r.files.get(root+'/a.md')),'A');
});

test('custom configuration folders are excluded on both ends',async()=>{
    const r=new Remote();await seed(r,'config/plugins/other/data.json','private config');await seed(r,'note.md','note');
    const d=device(r,{'config/plugins/local/data.json':'local settings'});d.app.vault.configDir='config';
    await d.sync();assert.equal(d.contents.has('config/plugins/other/data.json'),false);
    assert.equal(d.read('config/plugins/local/data.json'),'local settings');assert.equal(d.read('note.md'),'note');
    assert.equal(r.files.has(root+'/config/plugins/local/data.json'),false);
});

test('explicit lock recovery removes only the lock and preserves the pending operation',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'A'});
    r.fail=(op,path)=>{if(op==='upload'&&path===root+'/a.md')throw Error('offline');};await assert.rejects(d.sync());r.fail=null;
    r.folders.add(root+'/.sync_lock');r.files.set(root+'/.sync_lock/owner.json',bytes('stopped writer'));
    const pending=r.files.get(root+'/.sync_pending.json').slice(0);
    await d.engine().recoverLock();assert.equal(r.folders.has(root+'/.sync_lock'),false);
    assert.deepEqual(r.files.get(root+'/.sync_pending.json'),pending);await d.sync();assert.equal(text(r.files.get(root+'/a.md')),'A');
});

test('folder renames retain bytes before deleting their old paths without a bulk-delete false alarm',async()=>{
    const r=new Remote();const initial=Object.fromEntries(Array.from({length:12},(_,i)=>[`old/${i}.md`,`note ${i}`]));
    const d=device(r,initial);await d.sync();
    for(const [path,value]of Object.entries(initial)){d.remove(path);d.put(path.replace('old/','new/'),value);}
    await d.sync();
    for(const [path,value]of Object.entries(initial)){
        assert.equal(r.manifest().files[path].deleted,true);
        assert.equal(text(r.files.get(root+'/'+path.replace('old/','new/'))),value);
    }
    await stable(d,r);
});

test('a failed rename upload never removes the original remote files',async()=>{
    const r=new Remote();const d=device(r,{'old/a.md':'A','old/b.md':'B'});await d.sync();
    d.remove('old/a.md');d.remove('old/b.md');d.put('new/a.md','A');d.put('new/b.md','B');
    r.fail=(op,path)=>{if(op==='upload'&&path===root+'/new/b.md')throw Error('offline');};
    await assert.rejects(d.sync(),/offline/);
    assert.equal(text(r.files.get(root+'/old/a.md')),'A');assert.equal(text(r.files.get(root+'/old/b.md')),'B');
    r.fail=null;await d.sync();assert.equal(r.manifest().files['old/a.md'].deleted,true);
    assert.equal(r.manifest().files['old/b.md'].deleted,true);await stable(d,r);
});

test('unsupported sync references and traversal paths fail before any remote writes',()=>{
    const r=new Remote();const d=device(r);
    for(const folder of ['id:123','link:abc','/mydrive/../elsewhere','/mydrive/bad\\path']){
        assert.throws(()=>new SyncEngine(d.app,r,d.state,{addLog:async()=>{},flush:async()=>{}},folder));
    }
    assert.deepEqual(r.writes,[]);
});

test('view folder preparation never tries to create its virtual roots',async()=>{
    const r=new Remote();r.folders.add('/views');r.folders.add('/views/shared');const paths=[];const create=r.createFolder.bind(r);
    r.createFolder=async(path,action)=>{paths.push(path);return create(path,action);};
    await withRemoteDiagnostics(r).ensureRemoteFolder('/views/shared/notes');
    assert.deepEqual(paths,['/views/shared/notes']);
});

test('configurable max file size limit enforces custom threshold and normalizes invalid values',async()=>{
    assert.equal(normalizeMaxFileSizeMB(undefined),50);
    assert.equal(normalizeMaxFileSizeMB('abc'),50);
    assert.equal(normalizeMaxFileSizeMB(0),50);
    assert.equal(normalizeMaxFileSizeMB(-10),50);
    assert.equal(normalizeMaxFileSizeMB(150.8),150);
    assert.equal(normalizeMaxFileSizeMB(5000),1024);

    const r=new Remote();const d=device(r,{'big.bin':'payload'});
    d.app.vault.getAbstractFileByPath('big.bin').stat.size=60*1024*1024;

    // 默认 50 MB 上限应拦截 60 MB 文件
    await assert.rejects(d.sync(),/50 MB.*big\.bin/);

    // 自定义 20 MB 上限时报错信息应反映实际阈值
    const smallLimitEngine=new SyncEngine(d.app,r,d.state,{addLog:async()=>{},flush:async()=>{}},root,d.tracker,undefined,20);
    await assert.rejects(smallLimitEngine.runSync(true),/20 MB.*big\.bin/);

    // 调高至 150 MB 后应允许同步通过
    const largeLimitEngine=new SyncEngine(d.app,r,d.state,{addLog:async()=>{},flush:async()=>{}},root,d.tracker,undefined,150);
    await largeLimitEngine.runSync(true);
    assert.equal(text(r.files.get(root+'/big.bin')),'payload');
});

test('async remote deletion waits until lock and pending journal disappear before returning',async()=>{
    const r=new Remote();
    const pendingDeletes=new Map();
    const origDelete=r.deleteFile.bind(r);
    const origList=r.listFiles.bind(r);
    r.deleteFile=async path=>{
        r.fail?.('delete',path);
        // 模拟 NAS 后台异步删除：调用 delete 后目标在前 2 次列目录中仍可见
        pendingDeletes.set(path,2);
        return {success:true,data:{async_task_id:'task-1'}};
    };
    r.listFiles=async path=>{
        const res=await origList(path);
        for(const [target,remaining] of [...pendingDeletes.entries()]){
            if(target.startsWith(path+'/')){
                if(remaining<=1){
                    pendingDeletes.delete(target);
                    await origDelete(target);
                }else{
                    pendingDeletes.set(target,remaining-1);
                }
            }
        }
        return res;
    };
    const d=device(r,{'a.md':'A'});
    await d.sync();
    // 上一轮释放锁已确认彻底消失，紧接着再次同步不应撞上虚假锁冲突或残留 pending
    assert.equal(r.folders.has(root+'/.sync_lock'),false);
    assert.equal(r.files.has(root+'/.sync_pending.json'),false);
    await d.sync();
    assert.equal(text(r.files.get(root+'/a.md')),'A');
});

test('deleteRemoteAndWait fails closed when remote deletion stays pending past retries',async()=>{
    const r=new Remote();
    r.folders.add(root+'/.sync_lock');
    // 模拟远端异步删除一直未完成
    r.deleteFile=async()=>({success:true,data:{async_task_id:'task-stuck'}});
    await assert.rejects(
        deleteRemoteAndWait(r,root+'/.sync_lock',undefined,[5,10]),
        /Remote deletion is still in progress/
    );
});

test('successful upload transaction cleans up .sync_pending_data alongside .sync_pending.json',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'A'});
    await d.sync();
    assert.equal(r.files.has(root+'/.sync_pending.json'),false);
    assert.equal(r.files.has(root+'/.sync_pending_data'),false);
    assert.equal(text(r.files.get(root+'/a.md')),'A');
});

test('recoverInterruptedSync breaks deadlock from corrupted or missing pending payload without losing data',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'local version'});
    r.fail=(op,path)=>{if(op==='upload'&&path===root+'/a.md')throw Error('disconnect');};
    await assert.rejects(d.sync());
    r.fail=null;
    // 模拟 .sync_pending_data 被损坏或被外部清理
    r.files.delete(root+'/.sync_pending_data');
    // 常规同步与 rebuild/force 仍应严格失败关闭
    await assert.rejects(d.sync());
    await assert.rejects(d.engine().rebuildSyncState());
    await assert.rejects(d.engine().forceUpload());
    await assert.rejects(d.engine().forceDownload());
    // 显式触发“恢复中断的同步”后应清理损坏 WAL 并通过全量 3-Way 同步恢复上传
    await d.engine().recoverInterruptedSync();
    assert.equal(r.files.has(root+'/.sync_pending.json'),false);
    assert.equal(r.files.has(root+'/.sync_pending_data'),false);
    assert.equal(text(r.files.get(root+'/a.md')),'local version');
    await stable(d,r);
});

test('recoverInterruptedSync resolves diverged remote edit via conflict copy instead of deadlocking',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'base'});await d.sync();
    d.put('a.md','planned local');
    r.fail=(op,path)=>{if(op==='upload'&&path===root+'/a.md')throw Error('offline');};
    await assert.rejects(d.sync(),/offline/);
    r.fail=null;
    // 中断期间远端目标文件被外部修改
    r.files.set(root+'/a.md',bytes('external remote edit'));
    await assert.rejects(d.sync(),/Recovery stopped/);
    // 显式恢复后应丢弃冲突 WAL，通过全量扫描与 3-Way 冲突机制保留双方内容
    await d.engine().recoverInterruptedSync();
    assert.equal(r.files.has(root+'/.sync_pending.json'),false);
    assert.equal(r.files.has(root+'/.sync_pending_data'),false);
    const allContents=new Set([...d.contents.values()].map(buf=>text(buf)));
    assert.ok(allContents.has('planned local'));
    assert.ok(allContents.has('external remote edit'));
});

test('recoverInterruptedSync replays valid WAL normally and never discards WAL on transient download errors',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'A'});
    r.fail=(op,path)=>{if(op==='upload'&&path===root+'/a.md')throw Error('offline');};
    await assert.rejects(d.sync());
    // 暂存数据依然存在，但下载遇到瞬时网络错误：即使在 recoverInterruptedSync 中也不得误删 WAL
    r.fail=(op,path)=>{if(op==='download'&&path===root+'/.sync_pending_data')throw Error('transient network');};
    await assert.rejects(d.engine().recoverInterruptedSync(),/transient network/);
    assert.ok(r.files.has(root+'/.sync_pending.json'));
    assert.ok(r.files.has(root+'/.sync_pending_data'));
    // 网络恢复后，合法 WAL 正常重放并清理
    r.fail=null;
    await d.engine().recoverInterruptedSync();
    assert.equal(r.files.has(root+'/.sync_pending.json'),false);
    assert.equal(r.files.has(root+'/.sync_pending_data'),false);
    assert.equal(text(r.files.get(root+'/a.md')),'A');
});

test('deleting an unsynced newly created file clears orphan pending deletion after sync',async()=>{
    const r=new Remote();const d=device(r,{'keep.md':'keep'});await d.sync();
    // 新建尚未同步的草稿文件并被观测，在下次同步前立即删除
    d.put('draft.md','temp');
    d.tracker.observe(['draft.md']);
    d.remove('draft.md');
    assert.ok(d.tracker.pending.has('draft.md'));
    await d.sync();
    assert.equal(d.tracker.pending.has('draft.md'),false);
    assert.equal(d.tracker.pending.size,0);
    await stable(d,r);
});

test('all locale dictionaries maintain identical key sets',()=>{
    const enKeys=Object.keys(enLocale).sort();
    assert.deepEqual(Object.keys(zhCnLocale).sort(),enKeys);
    assert.deepEqual(Object.keys(esLocale).sort(),enKeys);
});

test('in-flight commit avoids re-downloading pending payload and duplicate target reads',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'v1'});
    const downloads=[];
    const origDownload=r.downloadFile.bind(r);
    r.downloadFile=async path=>{downloads.push(path);return origDownload(path);};

    // 新建文件上传：不应对数据文件或 .sync_pending_data 发起任何 downloadFile
    await d.sync();
    assert.equal(downloads.filter(p=>p.endsWith('/a.md')).length,0);
    assert.equal(downloads.filter(p=>p.endsWith('/.sync_pending_data')).length,0);

    // 修改已存在文件（快速同步）：仅预检下载旧目标文件 1 次，且不回拉 .sync_pending_data
    downloads.length=0;
    d.put('a.md','v2');
    await d.engine().runSync(false);
    assert.equal(downloads.filter(p=>p.endsWith('/a.md')).length,1);
    assert.equal(downloads.filter(p=>p.endsWith('/.sync_pending_data')).length,0);
    assert.equal(text(r.files.get(root+'/a.md')),'v2');
});

test('scanRemote enforces maxFileSizeMB before downloading when size metadata is present and after downloading otherwise',async()=>{
    const r=new Remote();
    const hugePath=root+'/huge.bin';
    r.files.set(hugePath,bytes('small-placeholder'));
    let downloadedHuge=false;
    const origDownload=r.downloadFile.bind(r);
    const origList=r.listFiles.bind(r);
    r.downloadFile=async path=>{if(path===hugePath)downloadedHuge=true;return origDownload(path);};
    // 场景 1：listFiles 返回超过 1 MB 的 size，应在调用 downloadFile 之前直接拦截
    r.listFiles=async path=>{
        const res=await origList(path);
        for(const item of res.data.items){if(item.name==='huge.bin')item.size=2*1024*1024;}
        return res;
    };
    const d=device(r);
    const limitEngine=new SyncEngine(d.app,r,d.state,{addLog:async()=>{},flush:async()=>{}},root,d.tracker,undefined,1);
    await assert.rejects(limitEngine.runSync(true),/1 MB.*huge\.bin/);
    assert.equal(downloadedHuge,false);

    // 场景 2：listFiles 未返回 size，但实际下载字节超限，应在下载后兜底拦截
    r.listFiles=origList;
    r.files.set(hugePath,new ArrayBuffer(1024*1024+16));
    await assert.rejects(limitEngine.runSync(true),/1 MB.*huge\.bin/);
    assert.equal(downloadedHuge,true);
});

test('external remote deletion preserves local files by default and eliminates quick/force deadlocks',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'A','b.md':'B'});
    await d.sync();
    // 模拟用户在 NAS File Station 外部直接删除了 a.md 与 b.md（manifest 仍无墓碑）
    r.files.delete(root+'/a.md');
    r.files.delete(root+'/b.md');
    // 快速同步下编辑 a.md 不应因 remoteUnchanged 下载不存在文件而死锁
    d.put('a.md','A-edited');
    await d.engine().runSync(false);
    assert.equal(text(r.files.get(root+'/a.md')),'A-edited');

    // 默认 preserve-local 策略下全量同步：本地未改动的 b.md 不被删除，而是自动重传恢复到 NAS
    await d.sync();
    assert.equal(d.read('b.md'),'B');
    assert.equal(text(r.files.get(root+'/b.md')),'B');

    // 再次外部删除 b.md 后执行 forceDownload / forceUpload / rebuild 均不死锁
    r.files.delete(root+'/b.md');
    await d.engine().forceDownload();
    assert.equal(d.read('b.md'),'B');
    assert.equal(r.manifest().files['b.md'].deleted,true);
    await d.engine().forceUpload();
    assert.equal(text(r.files.get(root+'/b.md')),'B');
    await stable(d,r);
});

test('external remote deletion moves unmodified local files to trash when delete-local policy is selected',async()=>{
    const r=new Remote();const d=device(r,{'unmodified.md':'keep','edited.md':'base'});
    await d.sync();
    // 模拟 NAS 外部同时删除两个文件，而本地仅修改了 edited.md
    r.files.delete(root+'/unmodified.md');
    r.files.delete(root+'/edited.md');
    d.put('edited.md','new local edit');

    const deletePolicyEngine=new SyncEngine(
        d.app,r,d.state,{addLog:async()=>{},flush:async()=>{}},root,d.tracker,undefined,50,'delete-local'
    );
    await deletePolicyEngine.runSync(true);
    // 本地未改动文件随外部删除移入回收站，本地有新编辑的文件保留并重新上传
    assert.equal(d.contents.has('unmodified.md'),false);
    assert.equal(r.manifest().files['unmodified.md'].deleted,true);
    assert.equal(d.read('edited.md'),'new local edit');
    assert.equal(text(r.files.get(root+'/edited.md')),'new local edit');
});

test('withRemoteDiagnostics caches ensured folders across uploads and invalidates cache on delete',async()=>{
    const r=new Remote();
    let createCalls=0;
    const origCreate=r.createFolder.bind(r);
    r.createFolder=async(path,action)=>{createCalls++;return origCreate(path,action);};
    const diag=withRemoteDiagnostics(r);
    await diag.uploadFile(root+'/sub/a.md',bytes('A'));
    const callsAfterFirst=createCalls;
    await diag.uploadFile(root+'/sub/b.md',bytes('B'));
    await diag.uploadFile(root+'/sub/c.md',bytes('C'));
    // 同目录后续上传命中缓存，不再重复探测祖先目录
    assert.equal(createCalls,callsAfterFirst);
    // 删除目录后缓存应失效，再次上传能自动重建该目录
    await diag.deleteFile(root+'/sub');
    await diag.uploadFile(root+'/sub/d.md',bytes('D'));
    assert.ok(createCalls>callsAfterFirst);
    assert.equal(text(r.files.get(root+'/sub/d.md')),'D');
});

test('ensureSyncFolder supports creating nested subfolders under /volumes/ without touching virtual roots',async()=>{
    const r=new Remote();
    r.folders.add('/volumes/vol1/share/notes');
    const origList=r.listFiles.bind(r);
    r.listFiles=async path=>{
        if(!r.folders.has(path)) throw Error('API Error Code: 1003');
        return origList(path);
    };
    const created=[];
    const origCreate=r.createFolder.bind(r);
    r.createFolder=async(path,action)=>{created.push([path,action]);return origCreate(path,action);};
    const diag=withRemoteDiagnostics(r);
    await diag.ensureRemoteFolder('/volumes/vol1/share/notes/sub/deep');
    assert.deepEqual(created,[
        ['/volumes/vol1/share/notes/sub','stop'],
        ['/volumes/vol1/share/notes/sub/deep','stop']
    ]);
    assert.equal(r.folders.has('/volumes/vol1/share/notes/sub/deep'),true);
});

test('case-only rename deletes old local path before downloading new case on case-insensitive disks',async()=>{
    const r=new Remote();
    const a=device(r,{'note.md':'v1'});
    await a.sync();

    // 构造大小写不敏感的本地文件系统替身（按 path.toLowerCase() 寻址，模拟 macOS / Windows 磁盘）
    const byLower=new Map();
    const storage=new Map();
    let tick=0;
    const putCI=(p,v)=>{
        const buf=typeof v==='string'?bytes(v):v;
        byLower.set(p.toLowerCase(),{file:new TFile(p,buf.byteLength,++tick),buf});
    };
    const appCI={
        vault:{
            configDir:'.obsidian',
            getFiles:()=>[...byLower.values()].map(x=>x.file),
            getAbstractFileByPath:p=>byLower.get(p.toLowerCase())?.file??null,
            readBinary:async file=>byLower.get(file.path.toLowerCase()).buf.slice(0),
            process:async(file,fn)=>{const cur=byLower.get(file.path.toLowerCase());const next=fn(text(cur.buf));putCI(file.path,next);return next;},
            modifyBinary:async(file,b)=>putCI(file.path,b),
            createBinary:async(p,b)=>putCI(p,b),
            createFolder:async()=>{}
        },
        fileManager:{trashFile:async file=>{byLower.delete(file.path.toLowerCase());}},
        adapter:undefined
    };
    appCI.vault.adapter={exists:async p=>storage.has(p),read:async p=>storage.get(p),write:async(p,v)=>storage.set(p,v)};
    const stateCI=new SyncState(appCI,'plugin','target');
    const trackerCI=new DeletionTracker();
    const runCI=()=>new SyncEngine(appCI,r,stateCI,{addLog:async()=>{},flush:async()=>{}},root,trackerCI).runSync(true);

    // 初始同步拉下 note.md
    await runCI();
    assert.equal(byLower.get('note.md')?.file.path,'note.md');

    // 设备 A 在远端将 note.md 重命名为 Note.md 并更新内容
    a.remove('note.md');
    a.put('Note.md','v2-renamed');
    await a.sync();

    // 大小写不敏感设备同步后，必须保留新的 Note.md，绝不能被后续 trashFile('note.md') 误删
    await runCI();
    assert.equal(byLower.size,1);
    assert.equal(byLower.get('note.md')?.file.path,'Note.md');
    assert.equal(text(byLower.get('note.md')?.buf),'v2-renamed');
});

test('live case and file/folder collisions block by default and auto-rename cleanly when configured',async()=>{
    // 场景 1：双存活大小写碰撞（本地 note.md 与远端 Note.md 同时存在且均未删除）
    const r=new Remote();
    await seed(r,'Note.md','remote upper');
    const d=device(r,{'note.md':'local lower'});

    // 默认 block 策略应拒绝并指明两个碰撞路径
    await assert.rejects(d.sync(),/Path collision detected.*Note\.md.*note\.md|Path collision detected.*note\.md.*Note\.md/);
    assert.equal(d.read('note.md'),'local lower');
    assert.equal(text(r.files.get(root+'/Note.md')),'remote upper');

    // 切换为 rename 策略后应自动改名碰撞方，保留双方内容并收敛
    const renameEngine=()=>new SyncEngine(
        d.app,r,d.state,{addLog:async()=>{},flush:async()=>{}},root,d.tracker,undefined,50,'preserve-local','rename'
    );
    await renameEngine().runSync(true);
    assert.equal(d.read('Note.md'),'remote upper');
    const collisionPath=[...d.contents.keys()].find(p=>p.includes('(Collision '));
    assert.ok(collisionPath);
    assert.equal(d.read(collisionPath),'local lower');
    assert.equal(text(r.files.get(root+'/'+collisionPath)),'local lower');
    await stable(d,r);

    // 场景 2：文件与目录同名碰撞（本地文件 notes 与远端目录文件 notes/a.md）
    const r2=new Remote();
    await seed(r2,'notes/a.md','nested note');
    const d2=device(r2,{'notes':'flat file'});
    await assert.rejects(d2.sync(),/Path collision detected.*notes.*notes\/a\.md/);
    const renameEngine2=()=>new SyncEngine(
        d2.app,r2,d2.state,{addLog:async()=>{},flush:async()=>{}},root,d2.tracker,undefined,50,'preserve-local','rename'
    );
    await renameEngine2().runSync(true);
    assert.equal(d2.read('notes/a.md'),'nested note');
    const renamedFlat=[...d2.contents.keys()].find(p=>p.startsWith('notes (Collision '));
    assert.ok(renamedFlat);
    assert.equal(d2.read(renamedFlat),'flat file');
    await stable(d2,r2);
});

test('quick sync reuses snapshot hash when mtime and size match while full sync still verifies actual bytes',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'alpha','b.md':'beta','c.md':'gamma'});
    await d.sync();
    const readPaths=[];
    const origRead=d.app.vault.readBinary;
    d.app.vault.readBinary=async file=>{readPaths.push(file.path);return origRead(file);};

    // 无改动时的快速同步应对全部未变文件实现零 readBinary
    await d.engine().runSync(false);
    assert.deepEqual(readPaths,[]);

    // 仅修改 b.md 时，快速同步只读取 b.md，不读取 a.md / c.md
    d.put('b.md','beta-updated');
    await d.engine().runSync(false);
    assert.ok(readPaths.every(p=>p==='b.md'));
    assert.ok(readPaths.length>=1);
    assert.equal(text(r.files.get(root+'/b.md')),'beta-updated');

    // 全量同步仍全盘读取所有文件以核验磁盘真实字节
    readPaths.length=0;
    await d.engine().runSync(true);
    assert.deepEqual([...new Set(readPaths)].sort(),['a.md','b.md','c.md']);
});

test('acquireLock retries once across TOCTOU lock release and cleans up empty lock dir on owner upload failure',async()=>{
    // 场景 1：TOCTOU —— 第一次 createFolder 撞上刚释放的锁，hasRemoteFile 为 false，第二次重试成功拿到锁
    const r=new Remote();
    let createCalls=0;
    const origCreate=r.createFolder.bind(r);
    r.createFolder=async(path,action)=>{
        createCalls++;
        if(createCalls===1) throw Error('exists');
        return origCreate(path,action);
    };
    const m=new ManifestManager(r,root);
    assert.equal(await m.acquireLock('devA'),true);
    assert.equal(createCalls,2);
    await m.releaseLock('devA');
    assert.equal(r.folders.has(root+'/.sync_lock'),false);

    // 场景 2：建出空 .sync_lock 后上传 owner.json 失败，自动清理空锁目录不留死锁
    const r2=new Remote();
    r2.fail=(op,path)=>{if(op==='upload'&&path===root+'/.sync_lock/owner.json')throw Error('upload owner failed');};
    const m2=new ManifestManager(r2,root);
    await assert.rejects(m2.acquireLock('devB'),/upload owner failed/);
    assert.equal(r2.folders.has(root+'/.sync_lock'),false);
});

test('bulk deletion protection prevents identical-content bypass while allowing normal small-vault deletions',async()=>{
    // 场景 1：11 个相同内容的模板文件，删除其中 10 个仅留 1 个既有文件，必须触发批量删除保护
    const r=new Remote();
    const templates=Object.fromEntries(Array.from({length:11},(_,i)=>[`tpl-${i}.md`,'same template']));
    const d=device(r,templates);
    await d.sync();
    for(let i=1;i<11;i++) d.remove(`tpl-${i}.md`);
    await assert.rejects(d.sync(),/Bulk deletion/);
    assert.ok(r.files.has(root+'/tpl-1.md'));

    // 场景 2：8 篇笔记的小库正常删除 2 篇（非清库、未达 5 篇）不应被误拦截
    const r2=new Remote();
    const smallVault=Object.fromEntries(Array.from({length:8},(_,i)=>[`n-${i}.md`,`content ${i}`]));
    const d2=device(r2,smallVault);
    await d2.sync();
    d2.remove('n-0.md');
    d2.remove('n-1.md');
    await d2.sync();
    assert.equal(r2.manifest().files['n-0.md'].deleted,true);
    assert.equal(r2.manifest().files['n-1.md'].deleted,true);
});

test('active user cancellation does not pollute persistent Error sync logs',async()=>{
    const r=new Remote();const d=device(r,{'a.md':'A'});
    const ctrl=new AbortController();
    ctrl.abort();
    await assert.rejects(d.engine(ctrl.signal).runSync(false),/Sync stopped/);
    assert.equal(d.logs.filter(l=>l.action==='Error').length,0);
});

test('lock owner.json stores deviceId and acquiredAt metadata while path validation rejects control chars',async()=>{
    const r=new Remote();
    const m=new ManifestManager(r,root);
    await m.acquireLock('device-xyz');
    const ownerPayload=JSON.parse(text(r.files.get(root+'/.sync_lock/owner.json')));
    assert.equal(ownerPayload.deviceId,'device-xyz');
    assert.equal(typeof ownerPayload.token,'string');
    assert.equal(typeof ownerPayload.acquiredAt,'number');
    await m.assertLock();
    await m.releaseLock('device-xyz');

    assert.throws(()=>remoteFilePath('/mydrive/notes','bad\x00name.md'),/invalid response/i);
    assert.throws(()=>remoteFilePath('/mydrive/notes','../escape.md'),/invalid response/i);
});
