import {test,expect,chromium,firefox,webkit} from '@playwright/test';
import {createServer} from 'node:http';
import {readFile,rm} from 'node:fs/promises';
import {join,resolve,extname,sep} from 'node:path';
import {temporary} from './helpers.mjs';
import {firefoxOptions} from './firefox.mjs';
import {identity,signedRecord} from './client-fixture.mjs';
import {checkSignature} from './dht-gateway-fixture.mjs';
import {createHash} from 'node:crypto';
import bencode from 'bencode';
const hash='42'.repeat(20),pointer=signedRecord(hash,1);
async function fixture(browserName:string){
 const root=await temporary(),assets=resolve('dist/browser'),sockets=new Set<any>();let currentPointer=pointer;
 const server=createServer(async(req,res)=>{try{
  const path=new URL(req.url!,'http://localhost').pathname;
  if(path==='/empty'){res.setHeader('Content-Type','text/html');res.end('<!doctype html><title>Authorization fixture</title>');return;}
  if(path.startsWith('/dht/')){const known=path.endsWith(identity.key)&&req.method==='GET';res.writeHead(known?200:404,{'Content-Type':'application/json'});res.end(JSON.stringify(known?currentPointer:{}));return;}
  const file=resolve(assets,'.'+(path==='/'?'/index.html':path));if(!file.startsWith(assets+sep))throw Error('Invalid path');
  res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.wasm':'application/wasm','.css':'text/css'} as any)[extname(file)]||'application/octet-stream');res.end(await readFile(file));
 }catch{res.writeHead(404);res.end();}});
 server.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));});await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+(server.address() as any).port;
 let context:any;
 try{context=await ({chromium,firefox,webkit} as any)[browserName].launchPersistentContext(join(root,'profile'),{headless:true,...(browserName==='chromium'?{channel:'chrome'}:browserName==='firefox'?firefoxOptions():{})});}
 catch(error){for(const s of sockets)s.destroy();await new Promise<void>(r=>server.close(()=>r()));await rm(root,{recursive:true,force:true});throw error;}
 await context.route('**/*',async(route:any)=>{if(!route.request().url().startsWith(base+'/')&&!route.request().url().startsWith('blob:'))await route.abort();else await route.continue();});
 return {base,context,page:context.pages()[0],setPointer(value:any){currentPointer=value;},async close(){await context.close();for(const s of sockets)s.destroy();await new Promise<void>(r=>server.close(()=>r()));await rm(root,{recursive:true,force:true});}};
}

test('Web recovery lets other posts progress while peers or metadata are missing',async({browserName})=>{
 const f=await fixture(browserName);
 try{
  await f.page.goto(f.base+'/empty');
  const result=await f.page.evaluate(async()=>{
   const {Restorations}=await import('./browser/restoration.js' as string);
   const posts=['a','b','c'].map((id,i)=>({id,restoration:{operation:i+1}}));
   const records:Record<string,any>={},opening=new Set<string>(),live=new Map<string,any>();
   const started:string[]=[],finished:string[]=[],enabled:string[]=[];
   const transfers={records,opening,live,
    add:async(_:string,{owner}:{owner:string})=>{
     const id=owner.split(':')[1];opening.add(id);
     return records[id]={id,active:true,metainfo:new Uint8Array([1])};
    },
    enablePayload:async(record:any)=>{enabled.push(record.id);record.payload_enabled=true;}
   };
   const queue=new Restorations({domain:{publishing:{posts}},transfers,changed(){},warning(e:Error){throw e;},
    network:{lookup:async()=>null},storage:{call:async()=>[]},reconcile:async()=>{}});
   queue.job=async(id:string)=>({id,operation:posts.find(p=>p.id===id)!.restoration.operation,
    magnet:'magnet:?xs=urn:btpk:test',next:{hash:id}});
   queue.change=async({id}:{id:string},action:string)=>{
    if(action==='begin')started.push(id);
    else if(action==='catalog'){finished.push(id);posts.splice(posts.findIndex(p=>p.id===id),1);}
    else throw Error(action);
    return {complete:action==='catalog'};
   };
   const tick=async()=>{queue.pump();await Promise.all(queue.running.values());};
   const ready=(id:string,done:boolean)=>{opening.delete(id);records[id].meta={catalog:true};live.set(id,{ready:true,done});};
   await tick();const first=started.slice();
   ready('a',false);await tick();await tick();
   ready('c',true);await tick();
   const whileWaiting=finished.slice();
   posts.splice(posts.findIndex(p=>p.id==='b'),1);
   live.get('a').done=true;await tick();
   return {first,started,enabled,whileWaiting,finished,pending:queue.waiting.size};
  });
  expect(result).toEqual({first:['a','b'],started:['a','b','c'],enabled:['a','c'],whileWaiting:['c'],finished:['c','a'],pending:0});
 }finally{await f.close();}
});

test('Web transfer permission and payload release are independent of metadata',async({browserName})=>{
 const f=await fixture(browserName);try{await f.page.goto(f.base+'/empty');const result=await f.page.evaluate(async()=>{
  const {Transfers}=await import('./browser/transfers.js' as string),engine:any=Object.create(Transfers.prototype);engine.live=new Map();engine.pendingPaused=new Map();engine.authorizations={};engine.closed=false;
  const record:any={id:'a'.repeat(40),active:true,payload_enabled:false,permission:'policy',owners:[],warning:'Tracker unavailable'};
  const before=engine.view(record);engine.authorizations[record.id]='not_requested';const unsolicited=engine.view(record);engine.authorizations[record.id]='required';const unknown=engine.view(record);
  const torrent:any={ready:true,files:[{path:'body.md',length:10,downloaded:0}],pieces:[1],length:10,done:false,select(){selections++;}};let selections=0;
  engine.live.set(record.id,torrent);record.meta={total:10};const required=engine.view(record);
  record.permission='explicit';const explicit=engine.view(record);record.permission='recovery';const recovery=engine.view(record);record.permission='policy';engine.authorizations[record.id]='granted';const automatic=engine.view(record);
  let release:any;engine.save=()=>new Promise<void>(r=>release=r);const pending=engine.enablePayload(record,torrent),beforeCommit=selections;release();await pending;const afterCommit=selections;
  record.payload_enabled=false;engine.save=async()=>{throw Error('quota');};let failure='';try{await engine.enablePayload(record,torrent);}catch(e){failure=String(e);}const rolledBack=record.payload_enabled;
  record.payload_enabled=false;engine.save=()=>new Promise<void>(r=>release=r);const pausing=engine.enablePayload(record,torrent).catch((e:any)=>String(e));record.active=false;release();const pausedFailure=await pausing;
  const paused=engine.view(record);record.error='Invalid metadata';const invalid=engine.view(record);
  return {before,unsolicited,unknown,required,explicit,recovery,automatic,beforeCommit,afterCommit,failure,rolledBack,pausedFailure,selections,paused,invalid};
 });
 expect(result.unsolicited.state).toBe('Not downloaded');expect(result.before.state).toBe('Waiting for metadata');expect(result.unknown.state).toBe('Waiting for metadata');expect(result.before.warning).toBe('Tracker unavailable');expect(result.before.approval_size).toBeNull();
 expect(result.required.state).toBe('Awaiting approval');expect(result.explicit.state).toBe('Checking');expect(result.recovery.state).toBe('Checking');expect(result.automatic.state).toBe('Checking');
 expect(result.beforeCommit).toBe(0);expect(result.afterCommit).toBe(1);expect(result.failure).toContain('quota');expect(result.rolledBack).toBe(false);expect(result.selections).toBe(1);expect(result.pausedFailure).toContain('paused');expect(result.paused.state).toBe('Paused');expect(result.invalid.state).toBe('Error');
 }finally{await f.close();}
});

test('Web signed post waits for metadata without requesting approval, including after reload',async({browserName})=>{
 const f=await fixture(browserName),{page,base}=f;try{
  await page.goto(base);await expect(page.locator('#open-button')).toBeEnabled();
  const id=await page.evaluate(async({base,identity})=>{const service=(window as any).feedtorrentServices,s=await service.execute({kind:'snapshot'});await service.execute({kind:'command',command:{type:'configure',settings:{...s.settings,browser_gateways:[base],webtorrent_trackers:[base.replace('http:','ws:')+'/unavailable'],webtorrent_stun_server:''}}});return (await service.execute({kind:'command',command:{type:'follow_post',uri:'magnet:?xs=urn:btpk:'+identity.key+'&s='+identity.salt,config:{name:'Genesis fixture',mode:'current_catalog',automatic_limit:8*1048576}}})).id;},{base,identity});
  await page.goto(base+'/#/posts/'+id);
  await expect(page.locator('#post-reader .content-totals [role=status]')).toHaveText('Waiting for metadata');await expect(page.getByText('Waiting for metadata',{exact:true})).toHaveCount(1);await expect(page.locator('#post-approve')).toBeHidden();
  await page.reload();await expect(page.locator('#open-button')).toBeEnabled();await expect(page.locator('#post-reader .state')).toHaveText('Waiting for metadata');await expect(page.locator('#post-approve')).toBeHidden();
  const actual=await page.evaluate(async(hash:string)=>{const s=await (window as any).feedtorrentServices.execute({kind:'snapshot'});return s.transfers.find((t:any)=>t.id===hash);},hash);
  expect(actual.state).toBe('Waiting for metadata');expect(actual.total).toBe(0);expect(actual.files).toEqual([]);expect(actual.held).toBe(true);
  const toolbar=page.locator('#post-reader .reader-action-icons'),pin=toolbar.getByRole('button',{name:'Pin',exact:true});
  await expect(toolbar.getByRole('button',{name:'Show in Folder'})).toHaveCount(0);
  await expect(pin).toHaveAttribute('aria-pressed','false');await pin.click();
  await expect(pin).toHaveAttribute('aria-pressed','true');
  await expect(toolbar.getByRole('button',{name:'Remove',exact:true})).toBeDisabled();
 }finally{await f.close();}
});

test('Web v2 permission migration commits atomically and preserves namespace, bytes, keys and drafts',async({browserName})=>{
 const f=await fixture(browserName),{page,context,base}=f;try{
  await page.goto(base+'/empty');
  const original=await page.evaluate(async()=>{const {BrowserApp}=await import('./browser/runtime.js' as string),app=new BrowserApp();await app.start();
   const password='authorization migration';await app.execute({kind:'publishing',command:{action:'create_key',password,confirmation:password}});await app.execute({kind:'publishing',command:{action:'create_post',title:'Keep this draft'}});await app.close();
   const {Storage}=await import('./browser/rpc.js' as string),storage=new Storage();try{await storage.call({op:'init'});const state=await storage.call({op:'load'});state.version=2;state.retained={};await storage.call({op:'namespace',value:state.storage_namespace});await storage.call({op:'put',hash:'9'.repeat(40),index:0,data:new Uint8Array([9,8,7])});await storage.call({op:'save',state});return state;}finally{await storage.close();}});
  const fault=async(route:any)=>{const response=await route.fetch(),source=await response.text();await route.fulfill({response,body:source.replace("case 'save':","case 'save':if(v.state.version===4)throw new DOMException('Migration quota','QuotaExceededError');")});};
  await context.route('**/browser/worker.js',fault);
  const failure=await page.evaluate(async()=>{const {BrowserApp}=await import('./browser/runtime.js' as string),app=new BrowserApp();try{await app.start();return '';}catch(e){return String(e);}finally{await app.close();}});expect(failure).toMatch(/storage|quota|space/i);
  const preserved=await page.evaluate(async()=>{const {Storage}=await import('./browser/rpc.js' as string),storage=new Storage();try{await storage.call({op:'init'});return await storage.call({op:'load'});}finally{await storage.close();}});expect(preserved).toEqual(original);
  await context.unroute('**/browser/worker.js',fault);
  const migrated=await page.evaluate(async()=>{const {BrowserApp}=await import('./browser/runtime.js' as string),app=new BrowserApp();try{await app.start();const snapshot=await app.snapshot(),state=await app.storage.call({op:'load'}),bytes=await app.storage.call({op:'get',hash:'9'.repeat(40),index:0,offset:0,length:3});return {state,bytes:Array.from(bytes),snapshot};}finally{await app.close();}});
  expect(migrated.state.version).toBe(4);expect(migrated.state.storage_namespace).toBe(original.storage_namespace);expect(migrated.bytes).toEqual([9,8,7]);expect(migrated.snapshot.publishing.has_key).toBe(true);expect(migrated.snapshot.publishing.posts.some((p:any)=>p.title==='Keep this draft')).toBe(true);
  const permissions=await page.evaluate(async()=>{const {migrateStorage}=await import('./browser/storage-state.js' as string);const old={version:2,transfers:{a:{authorized:true,active:false,owners:[]},b:{authorized:false,active:true,owners:[]}},retained:{c:{authorized:false,active:false,owners:['restoring:own']}},storage_namespace:'a'.repeat(32)};const next=migrateStorage(old,'b'.repeat(32));return {old,next};});
  expect(permissions.old.transfers.a.authorized).toBe(true);expect(permissions.next.transfers.a.payload_enabled).toBe(true);expect(permissions.next.transfers.a.permission).toBe('policy');expect(permissions.next.transfers.a.active).toBe(false);expect(permissions.next.transfers.b.payload_enabled).toBe(false);expect(permissions.next.retained.c.permission).toBe('recovery');expect(permissions.next.retained.c.active).toBe(false);expect(permissions.next.transfers.a).not.toHaveProperty('authorized');
 }finally{await f.close();}
});


test('Web invalid post metadata reports Error without releasing its payload',async({browserName})=>{
 const f=await fixture(browserName);try{
  const info={length:3,name:'invalid-post','piece length':16384,pieces:createHash('sha1').update('abc').digest()},metainfo=Array.from(bencode.encode({info})),id=createHash('sha1').update(bencode.encode(info)).digest('hex');f.setPointer(signedRecord(id,1));
  await f.page.goto(f.base+'/empty');
  await f.page.evaluate(async({base,identity,metainfo})=>{const {BrowserApp}=await import('./browser/runtime.js' as string),app=(window as any).testApp=new BrowserApp();await app.start();
   await app.execute({kind:'command',command:{type:'configure',settings:{...app.domain.settings,browser_gateways:[base],webtorrent_trackers:[],webtorrent_stun_server:''}}});
   // Supply the exact received metainfo at the transport boundary; validation stays real.
   const add=app.transfers.add.bind(app.transfers);app.transfers.add=(_input:any,options:any)=>add(new Uint8Array(metainfo),options);
   await app.execute({kind:'command',command:{type:'follow_post',uri:'magnet:?xs=urn:btpk:'+identity.key+'&s='+identity.salt,config:{name:'Invalid post fixture',mode:'current_catalog',automatic_limit:8*1048576}}});
  },{base:f.base,identity,metainfo});
  await expect.poll(()=>f.page.evaluate(async(id:string)=>{const s=await (window as any).testApp.snapshot();return s.transfers.find((t:any)=>t.id===id)?.state;},id)).toBe('Error');
  const actual=await f.page.evaluate(async(id:string)=>{const app=(window as any).testApp,s=await app.snapshot();return {transfer:s.transfers.find((t:any)=>t.id===id),enabled:app.data.transfers[id].payload_enabled};},id);
  expect(actual.enabled).toBe(false);expect(actual.transfer.held).toBe(true);expect(actual.transfer.error).not.toBe('');
  await f.page.evaluate(()=>(window as any).testApp.close());
 }finally{await f.close();}
});

test('Web moves v3 metainfo to OPFS atomically and reads only on use', async ({browserName}) => {
 const f=await fixture(browserName),{page,context,base}=f;
 const info={length:1,name:'x','piece length':16384,pieces:Buffer.alloc(20,7)};
 const bytes=Array.from(bencode.encode({info}));
 const infohash=createHash('sha1').update(bencode.encode(info)).digest('hex');
 const sha256=createHash('sha256').update(Buffer.from(bytes)).digest('hex');
 try{
  await page.goto(base+'/empty');
  const id=await page.evaluate(async bytes=>{
   const {BrowserApp}=await import('./browser/runtime.js' as string),app=new BrowserApp();
   try{
    await app.start({deferBackground:true});
    const password='migration test';
    await app.core({kind:'publishing',command:{action:'create_key',password,confirmation:password}});
    await app.core({kind:'publishing',command:{action:'create_post',title:'Local'}});
    const state=await app.storage.call({op:'load'}),saved=JSON.parse(state.application);
    const id=Object.keys(saved.library.posts)[0];
    saved.library.posts[id].draft.pages[0].entries=[
     {kind:'torrent',name:'one.torrent',data:bytes},
     {kind:'torrent',name:'two.torrent',data:bytes,original:{source:'sources/missing',path:['two.torrent'],modified:'browser',length:bytes.length}}
    ];
    await app.storage.call({op:'save',state:{...state,version:3,application:JSON.stringify(saved)}});
    return id;
   }finally{await app.close();}
  },bytes);
  const fault=async(route:any)=>{
   const response=await route.fetch(),source=await response.text();
   await route.fulfill({response,body:source.replace("case 'save':","case 'save':throw Error('migration aborted');")});
  };
  await context.route('**/browser/worker.js',fault);
  const failed=await page.evaluate(async()=>{
   const {BrowserApp}=await import('./browser/runtime.js' as string),app=new BrowserApp();
   try{await app.start({deferBackground:true});return '';}catch(error){return String(error);}finally{await app.close();}
  });
  expect(failed).toContain('migration aborted');
  await context.unroute('**/browser/worker.js',fault);
  const result=await page.evaluate(async({id,infohash,bytes})=>{
   const {Storage}=await import('./browser/rpc.js' as string),storage=new Storage();
   await storage.call({op:'init'});
   const previous=await storage.call({op:'load'});
   await storage.close();
   const {BrowserApp}=await import('./browser/runtime.js' as string),app=new BrowserApp();
   try{
    await app.start({deferBackground:true});
    const row=await app.storage.call({op:'load'});
    const post=await app.publishing({action:'get_post',id});
    const entries=post.draft.pages[0].entries;
    const source=entries[0].data.source;
    const preview=await app.publishing({action:'inspect_entry',id,page:1,infohash});
    const built=await app.storage.wasm({op:'build',draft:post.draft,magnet:app.domain.publishing.posts.find((p:any)=>p.id===id).magnet,previous:{},time:1700000000});
    const task=await app.execute({kind:'import_start',owner:{kind:'own',id},page:1,revision:post.revision,files:[{path:['three.torrent'],size:bytes.length}]});
    await app.upload(task.id,0,new Blob([new Uint8Array(bytes)]),new AbortController().signal,()=>{});
    const imported=await app.execute({kind:'import_commit',id:task.id});
    const damaged=Uint8Array.from(bytes);damaged[damaged.length-3]^=1;
    await app.storage.call({op:'source_write',name:source,offset:0,data:damaged,total:damaged.length});
    return {previous:previous.version,old:JSON.parse(previous.application).library.posts[id].draft.pages[0].entries[0].data,
     version:row.version,entries:JSON.parse(row.application).library.posts[id].draft.pages[0].entries,
     keep:app.domain.sources,ids:post.torrent_ids,preview:preview.source,root:built.root,imported:imported.draft.pages[0].entries[2]};
   }finally{await app.close();}
  },{id,infohash,bytes});
  expect(result.previous).toBe(3);expect(result.old).toEqual(bytes);
  expect(result.version).toBe(4);
  expect(result.entries[0]).toMatchObject({kind:'stored_torrent',data:{length:bytes.length,sha256,infohash}});
  expect(result.entries[1].data).toEqual(result.entries[0].data);
  expect(result.keep).toContain(result.entries[0].data.source);
  expect(result.ids.map((v:any)=>v.infohash)).toEqual([infohash,infohash]);
  expect(result.preview).toEqual(bytes);expect(result.root).toMatch(/^[a-f0-9]{40}$/);
  expect(result.imported.kind).toBe('stored_torrent');
  expect(result.imported.data.source).toBe(result.imported.original.source);
  const after=await page.evaluate(async({id,infohash})=>{
   const {BrowserApp}=await import('./browser/runtime.js' as string),app=new BrowserApp();
   try{
    await app.start({deferBackground:true});
    const post=await app.publishing({action:'get_post',id});
    const errors=[];
    for(const run of [
     ()=>app.publishing({action:'inspect_entry',id,page:1,infohash}),
     ()=>app.storage.wasm({op:'build',draft:post.draft,previous:{},time:1700000000}),
    ])try{await run();}catch(e){errors.push(String(e));}
    return {count:post.torrent_ids.length,errors};
   }finally{await app.close();}
  },{id,infohash});
  expect(after.count).toBe(3);expect(after.errors).toHaveLength(2);
  for(const error of after.errors)expect(error).toMatch(/metadata does not match/);
 }finally{await f.close();}
});


test('Web colors local catalog references from WASM and Library state', async ({browserName}) => {
  const f = await fixture(browserName);
  try {
    const sha = (bytes: Uint8Array) => createHash('sha1').update(bytes).digest();
    const childData = Buffer.from('Model payload');
    const child = {name: 'model.bin', length: childData.length, 'piece length': 16384, pieces: sha(childData)};
    const childId = sha(bencode.encode(child)).toString('hex');
    const files = [
      {path: ['metadata', 'body.md'], bytes: Buffer.from(
        `[Model](model.torrent) · [Magnet](magnet:?xt=urn:btih:${childId})`
      )},
      {path: ['model.torrent'], bytes: Buffer.from(bencode.encode({info: child}))},
    ];
    const info = {
      name: 'Local catalog', 'piece length': 16384, pieces: sha(Buffer.concat(files.map(f => f.bytes))),
      files: files.map(f => ({path: f.path, length: f.bytes.length, sha1: sha(f.bytes)})),
      bep49: {},
    };
    const catalog = sha(bencode.encode(info)).toString('hex');
    const pack = {
      metainfo: Array.from(bencode.encode({info})),
      files: files.map(f => ({path: f.path, data: Array.from(f.bytes)})),
    };
    await f.page.goto(f.base + '/empty');
    await f.page.evaluate(async ({pack, catalog}) => {
      const {BrowserApp} = await import('./browser/runtime.js' as string);
      const app = new BrowserApp();
      try {
        await app.start({deferBackground: true});
        await app.transfers.seed(pack, null);
        await app.core({kind: 'pin', id: catalog});
      } finally {
        await app.close();
      }
    }, {pack, catalog});
    await f.page.goto(f.base + '/#/library/' + catalog);
    const reader = f.page.locator('#library-reader');
    const links = ['Model', 'Magnet', 'model.bin'].map(name => reader.getByRole('link', {name, exact: true}));
    for (const link of links) await expect(link).toHaveAccessibleDescription('Not in Library');

    await f.page.evaluate(async ({childId, bytes}) => {
      const call = (command: object) => (window as any).feedtorrentServices.execute({kind: 'command', command});
      await call({type: 'add_torrent', data: bytes});
      await call({type: 'pause', id: childId});
    }, {childId, bytes: Array.from(bencode.encode({info: child}))});
    for (const link of links) await expect(link).toHaveAccessibleDescription('In Library');
  } finally {
    await f.close();
  }
});

test('Web My profile publishes without a salt and recovers the signed pointer after local deletion',async({browserName})=>{
 const f=await fixture(browserName);
 const password='Web profile fixture password';
 try{
  await f.page.goto(f.base+'/#/library');
  await f.page.waitForFunction(()=>!!(window as any).feedtorrentServices);
  const call=(kind:string,command?:object)=>f.page.evaluate(({kind,command})=>
    (window as any).feedtorrentServices.execute({kind,command}),{kind,command});
  const snapshot=await call('snapshot');
  await call('command',{type:'configure',settings:{...snapshot.settings,browser_gateways:[f.base],webtorrent_trackers:[]}});
  await call('publishing',{action:'create_key',password,confirmation:password});
  const key=(await call('snapshot')).publishing.public_key;
  const id=createHash('sha1').update(Buffer.from(key,'hex')).digest('hex');
  let outage=true, pointer:any=null, puts=0;
  await f.page.route(url=>url.pathname==='/dht/mutable/'+key,async(route:any)=>{
   expect(new URL(route.request().url()).searchParams.get('salt')).toBe('');
   if(route.request().method()==='PUT'){
    const record=route.request().postDataJSON();
    const bytes=Buffer.from(bencode.encode({seq:Number(record.sequence),v:bencode.decode(Buffer.from(record.value,'hex'))})).subarray(1,-1);
    expect(checkSignature(Buffer.from(record.signature,'hex'),bytes,Buffer.from(key,'hex'))).toBe(true);
    puts++;
    pointer={key,salt:'',...record};
    await route.fulfill({json:{target:id,acknowledged_nodes:1}});
   }else if(outage){
    await route.fulfill({status:503,body:'Unavailable'});
   }else if(pointer){
    await route.fulfill({json:pointer});
   }else{
    await route.fulfill({status:404,body:'Missing'});
   }
  });
  const control=f.page.getByRole('button',{name:'My profile',exact:true});
  await control.click();
  await expect(f.page.locator('#my-profile-error')).toContainText('503');
  await expect(f.page.locator('#my-profile-create')).toBeHidden();
  outage=false;
  await f.page.locator('#my-profile-retry').click();
  await f.page.locator('#my-profile-create').click();
  await f.page.locator('#creation-body').fill('About this Web publisher');
  await expect(f.page.locator('#creation-status')).toHaveText('Draft saved');
  await f.page.locator('#creation-submit').click();
  await f.page.locator('#creation-password').fill(password);
  await f.page.locator('#creation-password-submit').click();
  await expect.poll(async()=> (await call('snapshot')).publishing.posts[0]?.published_sequence).toBe('0');
  expect(puts).toBeGreaterThan(0);
  const published=pointer;
  await expect(f.page.locator('#post-tree [data-key="own:'+id+'"]')).toHaveCount(0);
  await control.click();
  await expect(f.page.locator('#own-preview')).toContainText('About this Web publisher');
  await f.page.locator('#own-profile-delete').click();
  await f.page.locator('#post-remove-submit').click();
  await expect(f.page).toHaveURL(url => url.hash === '#/library');
  await control.click();
  await expect(f.page).toHaveURL(new RegExp('#/own/'+id+'/read'));
  const recovered=(await call('snapshot')).publishing.posts.find((p:any)=>p.id===id);
  expect(recovered).toMatchObject({magnet:'magnet:?xs=urn:btpk:'+key,sequence:'0',active:false});
  expect(pointer).toEqual(published);
 }finally{await f.close();}
});
