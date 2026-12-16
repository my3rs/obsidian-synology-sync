import { build } from 'esbuild';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const bundle = await build({
    stdin: { contents: `export {SyncController} from './src/sync/controller';
        export {LocalFS,isSyncWrite} from './src/fs/local';
        export {SyncLockedError} from './src/sync/manifest';
        export {SynologyApiError} from './src/api/response';
        export {SyncQueue} from './src/sync/queue';
        export {registerSyncTriggers} from './src/sync/triggers';
        export {renderSyncStatus} from './src/ui/status-bar';
        export {SyncLogger} from './src/sync/logger';
        export {SyncStatusView} from './src/ui/sync-status-view';
        export {RemoteFolderModal} from './src/ui/remote-folder-modal';
        export {t} from './src/locales';
        export {TFile,TFolder,Notice} from 'obsidian';`, resolveDir: process.cwd() },
    bundle: true, write: false, format: 'esm', platform: 'node',
    plugins: [{ name: 'obsidian-double', setup(b) {
        b.onResolve({ filter: /^obsidian$/ }, () => ({ path: 'obsidian', namespace: 'mock' }));
        b.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({ contents: `
            export class TFile { constructor(path) {this.path=path;this.name=path.split('/').pop();this.stat={mtime:1,size:1};} }
            export class TFolder { constructor(path) {this.path=path;} }
            export class ItemView { constructor(leaf) {this.leaf=leaf;this.app=leaf.app;this.contentEl=leaf.contentEl;} registerEvent() {} }
            export class Modal { constructor(app) {this.app=app;this.contentEl=app.modalEl;} close() {this.closed=true;} }
            export class Setting { constructor(el) {this.el=el;} addButton(fn) {const btn={disabled:false,setButtonText(){return this;},setCta(){return this;},setDisabled(v){this.disabled=v;return this;},onClick(cb){this.cb=cb;return this;}};fn(btn);this.el.buttons?.push(btn);return this;} }
            export class Notice { static messages=[]; constructor(message) {Notice.messages.push(message);} hide() {} setMessage(m) {Notice.messages.push(m);} }
            export const setIcon=(el,value)=>{el.icon=value;};export const setTooltip=(el,value)=>{el.tooltip=value;};
            export const getLanguage=()=> globalThis.mockLang ?? 'en';export const requestUrl=()=> {throw Error('Unexpected network');};` }));
    } }]
});
const { SyncController, SyncQueue, registerSyncTriggers, renderSyncStatus, LocalFS, isSyncWrite, SyncLockedError, SynologyApiError, SyncLogger, SyncStatusView, RemoteFolderModal, t, TFile, TFolder, Notice } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
Error.stackTraceLimit=3;
const flush=async()=>{for(let i=0;i<25;i++)await Promise.resolve();};
const bytes=value=>new TextEncoder().encode(value).buffer;

function setup(configured=true) {
    const timers=new Map();const delays=[];let nextTimer=0;
    globalThis.window={navigator:{onLine:true},setTimeout(fn,delay){delays.push(delay);timers.set(++nextTimer,fn);return nextTimer;},clearTimeout(id){timers.delete(id);}};
    Notice.messages=[];
    const files=new Map([['a.md',new TFile('a.md')]]);const contents=new Map([['a.md',bytes('A')]]);const storage=new Map();
    const events=[];const states=[];const counts=[];const calls=[];const signals=[];let operation=async()=>false;
    const app={loadLocalStorage:key=>storage.get(key),saveLocalStorage:(key,value)=>storage.set(key,value),
        vault:{configDir:'.obsidian',getFiles:()=>[...files.values()],getAbstractFileByPath:path=>files.get(path),
            readBinary:async file=>contents.get(file.path),
            process:async(file,fn)=>{const value=fn(new TextDecoder().decode(contents.get(file.path)));contents.set(file.path,bytes(value));controller.fileChanged(file);return value;},
            modifyBinary:async(file,value)=>{contents.set(file.path,value);controller.fileChanged(file);},
            createBinary:async(path,value)=>{const file=new TFile(path);files.set(path,file);contents.set(path,value);controller.fileChanged(file);},
            createFolder:async path=>{const folder=new TFolder(path);controller.fileChanged(folder);}},
        fileManager:{trashFile:async file=>{files.delete(file.path);contents.delete(file.path);controller.fileChanged(file,file.path);}},
        workspace:{trigger:event=>events.push(event),getActiveFile:()=>files.get('a.md')}};
    const plugin={app,settings:{nasUrl:configured?'https://nas.test':'',username:'user',password:'password',sid:configured?'sid':'',syncFolder:'/mydrive/test'},
        updateStatusBar:(state,count)=>{states.push(state);counts.push(count);},saveSettings:async()=>controller.settingsChanged(),
        getEngine:async signal=>{signals.push(signal);return {runSync:async full=>{calls.push(full);return operation();}};}};
    const controller=new SyncController(plugin);controller.initialize();
    return {controller,plugin,app,files,contents,storage,timers,delays,calls,signals,states,counts,events,setOperation(fn){operation=fn;},
        async ready(){controller.layoutReady();await flush();},
        async tick(){const entries=[...timers.entries()];timers.clear();for(const [,fn]of entries)fn();await flush();}};
}

test('unconfigured startup and automatic polls do not show repeated errors',async()=>{
    const d=setup(false);await d.ready();await d.controller.runSync(false);await d.controller.runSync(false);
    assert.deepEqual(d.calls,[]);assert.deepEqual(Notice.messages,[]);d.controller.dispose();
});

test('user deletion during sync is retained and schedules a follow-up',async()=>{
    const d=setup();await d.ready();let finish;d.setOperation(()=>new Promise(resolve=>{finish=resolve;}));
    const running=d.controller.runSync(false);await flush();const file=d.files.get('a.md');d.files.delete('a.md');
    d.controller.fileChanged(file,file.path);assert.ok(d.controller.deletions.pending.has('a.md'));
    finish(false);await running;d.setOperation(async()=>false);await d.tick();
    assert.equal(d.calls.length,3);assert.ok(d.controller.deletions.pending.has('a.md'));d.controller.dispose();
});

test('renamed descendants remain observed when deleted before the next sync',async()=>{
    const d=setup();await d.ready();d.files.delete('a.md');const renamed=new TFile('folder/b.md');d.files.set(renamed.path,renamed);
    d.controller.fileChanged(renamed,'a.md');d.files.delete(renamed.path);d.controller.fileChanged(renamed,renamed.path);
    assert.ok(d.controller.deletions.pending.has('a.md'));assert.ok(d.controller.deletions.pending.has('folder/b.md'));d.controller.dispose();
});

test('sync filesystem events do not become user changes or deletion intent',async()=>{
    const d=setup();await d.ready();const fs=new LocalFS(d.app);
    await fs.writeChecked('a.md',bytes('remote'),bytes('A'));await fs.delete('a.md');
    assert.equal(d.controller.deletions.pending.size,0);assert.equal(d.timers.size,0);
    assert.equal(isSyncWrite(d.app,'a.md'),false);d.controller.dispose();
});

test('changing NAS invalidates SID and cancels the captured connection',async()=>{
    const d=setup();await d.ready();let finish;d.setOperation(()=>new Promise(resolve=>{finish=resolve;}));
    const running=d.controller.runSync(false);await flush();const before=d.plugin.settings.lastSyncTime;
    d.plugin.settings.nasUrl='https://other.test';d.controller.settingsChanged();
    assert.equal(d.plugin.settings.sid,'');assert.equal(d.signals.at(-1).aborted,true);
    finish(true);await running;assert.equal(d.plugin.settings.lastSyncTime,undefined);assert.ok(before);d.controller.dispose();
});

test('unloading cancels work and prevents success notifications or scheduled retries',async()=>{
    const d=setup();await d.ready();let finish;d.setOperation(()=>new Promise(resolve=>{finish=resolve;}));
    const running=d.controller.runSync(false,true);await flush();d.controller.fileChanged(d.files.get('a.md'));
    const events=d.events.length;d.controller.dispose();assert.equal(d.signals.at(-1).aborted,true);
    finish(true);await running;assert.equal(d.events.length,events);assert.equal(d.timers.size,0);
});

test('normal automatic lock contention waits without an error notice',async()=>{
    const d=setup();d.setOperation(async()=>{throw new SyncLockedError();});await d.ready();
    assert.equal(Notice.messages.length,0);assert.equal(d.plugin.settings.lastSyncTime,undefined);
    assert.equal(d.states.at(-1),'waiting-lock');assert.equal(d.timers.size,1);d.controller.dispose();
});

test('queue coalesces edits, survives reload, and only acknowledges the captured generation',()=>{
    const d=setup();const queue=new SyncQueue(d.app,'target');queue.mark(['a.md','a.md','b.md','../escape']);
    const batch=queue.snapshot();assert.equal(batch.size,2);
    queue.mark(['a.md']);queue.complete(batch);
    const reloaded=new SyncQueue(d.app,'target');assert.deepEqual([...reloaded.snapshot().keys()],['a.md']);
    assert.equal(new SyncQueue(d.app,'other-target').snapshot().size,0);
    const otherApp={loadLocalStorage:()=>null,saveLocalStorage:()=>{}};
    assert.equal(new SyncQueue(otherApp,'target').snapshot().size,0);d.controller.dispose();
});

test('failed queue acknowledgement keeps pending work in memory and on disk',()=>{
    const d=setup();const queue=new SyncQueue(d.app,'target');queue.mark(['a.md']);
    const save=d.app.saveLocalStorage;d.app.saveLocalStorage=()=>{throw Error('disk full');};
    assert.throws(()=>queue.complete(queue.snapshot()),/disk full/);
    assert.equal(queue.snapshot().size,1);d.app.saveLocalStorage=save;
    assert.equal(new SyncQueue(d.app,'target').snapshot().size,1);d.controller.dispose();
});

test('malformed queue entries cannot introduce unsafe paths',()=>{
    const app={loadLocalStorage:()=>({schemaVersion:1,entries:[['../a','token'],['.obsidian/a','token'],['ok.md','token'],['bad.md',4],null]}),saveLocalStorage:()=>{}};
    assert.deepEqual([...new SyncQueue(app).snapshot().keys()],['ok.md']);
});

test('offline edits survive controller reload and resume synchronizes immediately',async()=>{
    const d=setup();await d.ready();d.controller.networkOffline();d.controller.fileChanged(d.files.get('a.md'));
    assert.equal(d.controller.pendingCount,1);assert.equal(d.states.at(-1),'waiting-network');assert.equal(d.timers.size,0);
    d.controller.dispose();const reloaded=new SyncController(d.plugin);reloaded.initialize();reloaded.networkOffline();
    reloaded.layoutReady();await flush();assert.equal(reloaded.pendingCount,1);assert.equal(d.calls.length,1);
    reloaded.resume(true);await flush();assert.equal(d.calls.length,2);assert.equal(reloaded.pendingCount,0);
    assert.equal(d.states.at(-1),'idle');reloaded.dispose();
});

test('same-path edit during sync remains queued and is not reported as synced',async()=>{
    const d=setup();await d.ready();d.controller.fileChanged(d.files.get('a.md'));let finish;
    d.setOperation(()=>new Promise(resolve=>{finish=resolve;}));const running=d.controller.runSync(false,true);await flush();
    d.controller.fileChanged(d.files.get('a.md'));finish(true);await running;
    assert.equal(d.controller.pendingCount,1);assert.equal(d.states.at(-1),'pending');assert.equal(d.counts.at(-1),1);
    assert.match(Notice.messages.at(-1),/1 items pending/);
    d.setOperation(async()=>false);await d.tick();assert.equal(d.controller.pendingCount,0);assert.equal(d.states.at(-1),'idle');d.controller.dispose();
});

test('failed sync retains the queue for the next attempt',async t=>{
    t.mock.method(console,'error',()=>{});
    const d=setup();await d.ready();d.controller.fileChanged(d.files.get('a.md'));
    d.setOperation(async()=>{throw Error('permission denied');});await d.controller.runSync(false);
    assert.equal(d.controller.pendingCount,1);assert.equal(d.states.at(-1),'error');
    d.setOperation(async()=>false);await d.controller.runSync(false);assert.equal(d.controller.pendingCount,0);d.controller.dispose();
});

test('pending record persistence failure remains visible instead of showing idle',async()=>{
    const d=setup();await d.ready();d.app.saveLocalStorage=()=>{throw Error('storage full');};
    d.controller.fileChanged(d.files.get('a.md'));
    assert.equal(d.states.at(-1),'error');assert.equal(d.controller.pendingCount,1);
    assert.match(Notice.messages.at(-1),/Could not save pending sync changes/);d.controller.dispose();
});

test('settings save failure cannot acknowledge pending changes',async t=>{
    t.mock.method(console,'error',()=>{});
    const d=setup();await d.ready();d.controller.fileChanged(d.files.get('a.md'));
    d.plugin.saveSettings=async()=>{throw Error('disk full');};await d.controller.runSync(false);
    assert.equal(d.controller.pendingCount,1);assert.equal(d.states.at(-1),'error');d.controller.dispose();
});

test('single-file transfer leaves unrelated queued paths pending',async()=>{
    const d=setup();await d.ready();const b=new TFile('b.md');d.files.set(b.path,b);
    d.controller.fileChanged(d.files.get('a.md'));d.controller.fileChanged(b);
    d.plugin.getEngine=async()=>({syncFile:async()=>true});await d.controller.transferActiveFile('upload');
    assert.equal(d.controller.pendingCount,1);assert.equal(d.states.at(-1),'pending');d.controller.dispose();
});

test('force download does not acknowledge local-only files',async()=>{
    const d=setup();await d.ready();d.controller.fileChanged(d.files.get('a.md'));
    d.plugin.getEngine=async()=>({forceDownload:async()=>true});await d.controller.forceDownload();
    assert.equal(d.controller.pendingCount,1);assert.equal(d.states.at(-1),'pending');d.controller.dispose();
});

test('lock retry retains full verification, backs off, and recovers without notices',async()=>{
    const d=setup();await d.ready();
    assert.deepEqual(d.calls,[false]);
    d.setOperation(async()=>{throw new SyncLockedError();});await d.controller.runSync(true);
    assert.equal(d.delays.at(-1),6000);await d.tick();assert.equal(d.delays.at(-1),12000);
    assert.deepEqual(d.calls,[false,true,true]);d.setOperation(async()=>false);await d.tick();
    assert.deepEqual(d.calls,[false,true,true,true]);assert.equal(d.states.at(-1),'idle');assert.equal(d.timers.size,0);
    assert.equal(Notice.messages.length,0);d.controller.dispose();
});

test('resume and full-sync requests during a running check produce one serialized follow-up',async()=>{
    const d=setup();await d.ready();let finish;d.setOperation(()=>new Promise(resolve=>{finish=resolve;}));
    const running=d.controller.runSync(false);await flush();d.controller.resume(true);d.controller.resume(true);
    await d.controller.runSync(true);assert.equal(d.calls.length,2);finish(false);await running;
    assert.equal(d.timers.size,1);d.setOperation(async()=>false);await d.tick();assert.deepEqual(d.calls,[false,false,true]);d.controller.dispose();
});

test('switching targets cannot acknowledge edits for the new target from an old run',async()=>{
    const d=setup();await d.ready();d.controller.fileChanged(d.files.get('a.md'));let finish;
    d.setOperation(()=>new Promise(resolve=>{finish=resolve;}));const running=d.controller.runSync(false);await flush();
    d.plugin.settings.syncFolder='/mydrive/other';d.controller.settingsChanged();d.controller.fileChanged(d.files.get('a.md'));
    finish(true);await running;assert.equal(d.controller.pendingCount,1);assert.equal(d.states.at(-1),'pending');d.controller.dispose();
});

test('offline network hints suppress automatic calls but allow a manual NAS check',async()=>{
    const d=setup();await d.ready();d.controller.networkOffline();await d.controller.runSync(false);
    assert.equal(d.calls.length,1);await d.controller.runSync(false,true);assert.equal(d.calls.length,2);
    d.controller.dispose();d.controller.resume(true);await flush();assert.equal(d.calls.length,2);
});

test('an offline hint cannot hide a permission or metadata failure already in flight',async t=>{
    t.mock.method(console,'error',()=>{});
    const d=setup();await d.ready();let fail;d.setOperation(()=>new Promise((_,reject)=>{fail=reject;}));
    const running=d.controller.runSync(false);await flush();d.controller.networkOffline();fail(Error('permission denied'));
    await running;assert.equal(d.states.at(-1),'error');assert.match(Notice.messages.at(-1),/permission denied/);d.controller.dispose();
});

test('foreground and connectivity listeners use plugin registration and ignore hidden focus',()=>{
    const d=setup();const doc={hidden:true};globalThis.document=doc;const listeners=[];const resumed=[];let offline=0;
    registerSyncTriggers({registerDomEvent:(target,type,fn)=>listeners.push({target,type,fn})},
        {resume:online=>resumed.push(online),networkOffline:()=>offline++});
    assert.equal(listeners.length,4);assert.equal(listeners.find(x=>x.type==='visibilitychange').target,doc);
    listeners.find(x=>x.type==='focus').fn();assert.deepEqual(resumed,[]);doc.hidden=false;
    listeners.find(x=>x.type==='visibilitychange').fn();listeners.find(x=>x.type==='online').fn();
    listeners.find(x=>x.type==='offline').fn();assert.deepEqual(resumed,[true,true]);assert.equal(offline,1);d.controller.dispose();
});

test('pending and waiting status labels expose the queue count accessibly',()=>{
    const el={empty(){},setAttribute(key,value){this[key]=value;}};
    renderSyncStatus(el,'pending',Date.now(),2);assert.match(el.tooltip,/2 items pending/);assert.equal(el['aria-label'],el.tooltip);
    renderSyncStatus(el,'waiting-lock',undefined,2);assert.match(el.tooltip,/another device/);
    renderSyncStatus(el,'waiting-network',undefined,2);assert.match(el.tooltip,/network/);
    renderSyncStatus(el,'pending',undefined,0);assert.match(el.tooltip,/check for updates/);assert.doesNotMatch(el.tooltip,/0 items/);
});

test('custom config paths and folder substitutions cannot be changed by LocalFS',async()=>{
    const d=setup();d.app.vault.configDir='config';const fs=new LocalFS(d.app);
    await assert.rejects(fs.write('config/plugins/data.json',bytes('secret')),/metadata is invalid/);
    d.files.set('folder',{path:'folder'});await assert.rejects(fs.delete('folder'),/File changed/);
    assert.ok(d.files.has('folder'));d.controller.dispose();
});

test('binary replacement checks its final read before overwriting',async()=>{
    const d=setup();const fs=new LocalFS(d.app);const original=new Uint8Array([255,1]).buffer;
    d.contents.set('a.md',new Uint8Array([255,2]).buffer);
    await assert.rejects(fs.writeChecked('a.md',new Uint8Array([255,3]).buffer,original),/File changed/);
    assert.deepEqual([...new Uint8Array(d.contents.get('a.md'))],[255,2]);d.controller.dispose();
});

test('HTTP 401 auth errors clear SID, stop background retries, and show actionable guidance',async t=>{
    t.mock.method(console,'error',()=>{});
    const d=setup();d.setOperation(async()=>{throw new SynologyApiError(1002,401);});
    await d.ready();
    assert.equal(d.plugin.settings.sid,'');
    assert.equal(d.states.at(-1),'error');
    assert.equal(d.timers.size,0);
    assert.match(Notice.messages.at(-1),/Session expired or access denied.*HTTP 401: API Error Code: 1002/);
    const callsBefore=d.calls.length;
    await d.controller.runSync(false);
    assert.equal(d.calls.length,callsBefore);
    d.controller.dispose();
});

test('wrapped HTTP 200 business auth errors preserve error chain and clear SID',async t=>{
    t.mock.method(console,'error',()=>{});
    const d=setup();
    const apiErr=new SynologyApiError(119,200);
    const diagErr=Object.assign(new Error('Failed to list folder (/mydrive/test): API Error Code: 119'),{originalError:apiErr});
    const listErr=Object.assign(new Error('Could not list remote folder /mydrive/test: Failed to list folder'),{originalError:diagErr});
    const recordErr=Object.assign(new Error('Could not read sync record /mydrive/test/.sync_manifest.json'),{originalError:listErr});
    d.setOperation(async()=>{throw recordErr;});
    await d.ready();
    assert.equal(d.plugin.settings.sid,'');
    assert.equal(d.states.at(-1),'error');
    assert.equal(d.timers.size,0);
    assert.match(Notice.messages.at(-1),/Session expired or access denied/);
    d.controller.dispose();
});

test('LocalFS.ensureFolder suppresses self-triggered folder create events during nested sync writes',async()=>{
    const d=setup();await d.ready();const fs=new LocalFS(d.app);
    await fs.write('nested/sub/b.md',bytes('B'));
    await fs.writeChecked('deep/dir/c.md',bytes('C'),null);
    assert.equal(d.controller.pendingCount,0);
    assert.equal(d.timers.size,0);
    assert.equal(isSyncWrite(d.app,'nested'),false);
    assert.equal(isSyncWrite(d.app,'nested/sub'),false);
    assert.equal(isSyncWrite(d.app,'deep/dir'),false);
    d.controller.dispose();
});

test('empty folder events do not pollute queue while non-empty folder operations only queue files',async()=>{
    const d=setup();await d.ready();
    // 新建、重命名、删除空文件夹不应增加待同步计数或触发定时同步
    d.controller.fileChanged(new TFolder('empty'));
    d.controller.fileChanged(new TFolder('empty-renamed'),'empty');
    d.controller.fileChanged(new TFolder('empty-renamed'),'empty-renamed');
    assert.equal(d.controller.pendingCount,0);
    assert.equal(d.timers.size,0);

    // 含子文件的文件夹重命名应仅将真实子文件路径加入队列，不把文件夹自身路径入队
    const subFile=new TFile('dir1/note.md');
    d.files.set(subFile.path,subFile);
    d.controller.fileChanged(subFile);
    await d.controller.runSync(false);
    assert.equal(d.controller.pendingCount,0);

    d.files.delete('dir1/note.md');
    const movedFile=new TFile('dir2/note.md');
    d.files.set(movedFile.path,movedFile);
    d.controller.fileChanged(new TFolder('dir2'),'dir1');
    const queued=[...new SyncQueue(d.app,'["https://nas.test","user","/mydrive/test"]').snapshot().keys()];
    assert.deepEqual(queued.sort(),['dir1/note.md','dir2/note.md']);
    assert.equal(d.controller.pendingCount,2);
    d.controller.dispose();
});

test('SyncLogger preserves order on failed flush, keeps concurrent addLog, and serializes clearAllLogs',async()=>{
    const disk=new Map();
    let failOnce=true;
    let releaseWrite;
    let blockNextWrite=false;
    const app={vault:{adapter:{
        exists:async p=>disk.has(p),
        read:async p=>disk.get(p),
        write:async(p,v)=>{
            if(failOnce){failOnce=false;throw new Error('disk busy');}
            if(blockNextWrite){blockNextWrite=false;await new Promise(r=>{releaseWrite=r;});}
            disk.set(p,v);
        }
    }}};
    const logger=new SyncLogger(app,'plugin');
    await logger.addLog({action:'Upload',file:'first.md'});
    await logger.addLog({action:'Upload',file:'second.md'});
    // 第一次写盘失败不应原地反转 buffer 顺序
    await assert.rejects(logger.flush(),/disk busy/);
    await logger.flush();
    assert.deepEqual((await logger.getLogs()).map(l=>l.file),['second.md','first.md']);

    // 写盘挂起期间并发 addLog 与 clearAllLogs：addLog 不丢，clearAllLogs 串行在 flush 之后生效
    await logger.addLog({action:'Upload',file:'third.md'});
    blockNextWrite=true;
    const flushing=logger.flush();
    await flush();
    await logger.addLog({action:'Upload',file:'fourth.md'});
    const clearing=logger.clearAllLogs();
    releaseWrite();
    await Promise.all([flushing,clearing]);
    assert.deepEqual(await logger.getLogs(),[]);
    // 确认 flush 期间未丢弃 fourth.md 的路径（单独测无 clear 场景）
    await logger.addLog({action:'Upload',file:'fifth.md'});
    blockNextWrite=true;
    const flushing2=logger.flush();
    await flush();
    await logger.addLog({action:'Upload',file:'sixth.md'});
    releaseWrite();
    await flushing2;
    await logger.flush();
    assert.deepEqual((await logger.getLogs()).map(l=>l.file),['sixth.md','fifth.md']);
});

test('SyncController suppresses repeated identical automatic error notices and preserves pendingFull across single-file transfer',async t=>{
    t.mock.method(console,'error',()=>{});
    const d=setup();await d.ready();
    d.setOperation(async()=>{throw new Error('file exceeds 50 MB limit');});
    await d.controller.runSync(false);
    const countAfterFirst=Notice.messages.length;
    assert.equal(countAfterFirst,1);
    // 连续后台轮询命中相同错误时不再重复弹 Notice
    await d.controller.runSync(false);
    await d.controller.runSync(false);
    assert.equal(Notice.messages.length,countAfterFirst);
    // 手动触发同步应正常弹出 Notice
    await d.controller.runSync(false,true);
    assert.ok(Notice.messages.some(m=>/file exceeds 50 MB limit/.test(m)));
    const countAfterManual=Notice.messages.length;
    // 同步恢复成功后，再次遇到相同后台错误应重新提示一次
    d.setOperation(async()=>false);
    await d.controller.runSync(false);
    d.setOperation(async()=>{throw new Error('file exceeds 50 MB limit');});
    await d.controller.runSync(false);
    assert.equal(Notice.messages.length,countAfterManual+1);

    // 验证单文件传输不会清除已挂起的 pendingFull
    d.setOperation(async()=>{throw new Error('temp failure');});
    await d.controller.runSync(true);
    d.plugin.getEngine=async()=>({
        syncFile:async()=>true,
        runSync:async full=>{d.calls.push(full);return false;}
    });
    await d.controller.transferActiveFile('upload');
    await d.tick();
    assert.equal(d.calls.at(-1),true);
    d.controller.dispose();
});

function mockEl(buttons=[]) {
    const children=[];
    const el={
        text:'',cls:'',children,buttons,removed:false,
        empty(){children.length=0;},
        addClass(c){this.cls=c;},
        setText(v){this.text=v;},
        setCssStyles(){},
        remove(){this.removed=true;},
        querySelector(){return null;},
        createDiv(opts={}){const child=mockEl(buttons);child.text=opts.text??'';child.cls=opts.cls??'';children.push(child);return child;},
        createEl(_tag,opts={}){const child=mockEl(buttons);child.text=opts.text??'';child.cls=opts.cls??'';children.push(child);return child;},
        createSpan(opts={}){const child=mockEl(buttons);child.text=opts.text??'';child.cls=opts.cls??'';children.push(child);return child;},
        collectTexts(){return [this.text,...children.filter(c=>!c.removed).flatMap(c=>c.collectTexts())].filter(Boolean);}
    };
    return el;
}

test('SyncStatusView handles unconfigured state, 1003 remoteNotFound, and ignores stale concurrent renders',async()=>{
    const d=setup(false);
    const contentEl=mockEl();
    let active=new TFile('a.md');
    let getClientCalls=0;
    const app={
        vault:{
            readBinary:async()=>bytes('A'),
            adapter:{exists:async()=>false,read:async()=>'',write:async()=>{}}
        },
        workspace:{getActiveFile:()=>active}
    };
    const plugin={
        app,
        manifest:{dir:'plugin'},
        settings:{nasUrl:'',username:'',sid:'',syncFolder:''},
        getClient:async()=>{getClientCalls++;throw new Error('should not call getClient');}
    };
    const view=new SyncStatusView({app,contentEl},plugin);
    await view.render();
    assert.equal(getClientCalls,0);
    assert.ok(contentEl.collectTexts().some(txt=>/NAS parameters missing/.test(txt)));

    // 已登录且远端 getMetadata 返回 null（1003 文件不存在）时应展示 remoteNotFound
    plugin.settings={nasUrl:'https://nas.test',username:'user',sid:'sid',syncFolder:'/mydrive/test'};
    let resolveSlow;
    let markSlowStarted;
    const slowStarted=new Promise(r=>{markSlowStarted=r;});
    plugin.getClient=async()=>({
        downloadFile:async()=>{throw new Error('missing');},
        listFiles:async()=>({success:true,data:{total:0,items:[]}}),
        getMetadata:async path=>{
            if(path.endsWith('/slow.md')){
                markSlowStarted();
                await new Promise(r=>{resolveSlow=r;});
            }
            return null;
        }
    });
    active=new TFile('slow.md');
    const slowRender=view.render();
    await slowStarted;
    active=new TFile('fast.md');
    await view.render();
    resolveSlow();
    await slowRender;
    const texts=contentEl.collectTexts();
    assert.ok(texts.includes('fast.md'));
    assert.ok(!texts.includes('slow.md'));
    assert.ok(texts.some(txt=>/File not found on remote/.test(txt)));
    d.controller.dispose();
});

test('RemoteFolderModal blocks selecting /team-folders virtual root and discards stale async listings',async()=>{
    const d=setup();
    const buttons=[];
    const modalEl=mockEl(buttons);
    let resolveTeam;
    const client={
        getTeamFolders:()=>new Promise(r=>{resolveTeam=r;}),
        listFiles:async()=>({success:true,data:{items:[{name:'Notes',type:'dir'}]}})
    };
    const selected=[];
    const modal=new RemoteFolderModal({modalEl},client,p=>selected.push(p));
    modal.onOpen();
    // 根路径禁用选择
    assert.equal(buttons[0].disabled,true);
    // 进入 /team-folders 虚拟根仍禁用选择，强行触发点击提示有效目录而不回调 onSelect
    modal.currentPath='/team-folders';
    const teamRender=modal.renderList();
    assert.equal(buttons[0].disabled,true);
    buttons[0].cb();
    assert.deepEqual(selected,[]);
    // 快速切换到 /mydrive，旧的 /team-folders 响应后返回不得覆盖 /mydrive 列表
    modal.currentPath='/mydrive';
    await modal.renderList();
    assert.equal(buttons[0].disabled,false);
    resolveTeam({success:true,data:{items:[{name:'StaleTeam'}]}});
    await teamRender;
    const texts=modal.contentContainer.collectTexts();
    assert.ok(texts.includes('Notes'));
    assert.ok(!texts.includes('StaleTeam'));
    buttons[0].cb();
    assert.deepEqual(selected,['/mydrive']);
    d.controller.dispose();
});

test('triggers coalesce same-tick visibilitychange + focus, status bar hides 0 pending, and i18n handles prefix fallback and literal $',()=>{
    const d=setup();
    const doc={hidden:false};globalThis.document=doc;
    const listeners=[];const resumed=[];
    registerSyncTriggers({registerDomEvent:(target,type,fn)=>listeners.push({target,type,fn})},
        {resume:online=>resumed.push(online),networkOffline:()=>{}});
    listeners.find(x=>x.type==='visibilitychange').fn();
    listeners.find(x=>x.type==='focus').fn();
    assert.deepEqual(resumed,[true]);

    const el={empty(){},setAttribute(k,v){this[k]=v;}};
    renderSyncStatus(el,'waiting-network',undefined,0);
    assert.doesNotMatch(el.tooltip,/0 pending/);
    renderSyncStatus(el,'waiting-lock',undefined,0);
    assert.doesNotMatch(el.tooltip,/0 pending/);

    // 测试语言前缀回退（zh-CN -> zh）与变量中的 $& / $$ 字面量保留
    globalThis.mockLang='zh-CN';
    assert.match(t('safety.localChanged',{path:'price$$&$1.md'}),/price\$\$&\$1\.md/);
    assert.match(t('status.waitingNetworkIdle'),/等待网络连接/);
    globalThis.mockLang='en';
    d.controller.dispose();
});
