import {test,expect,chromium,firefox,webkit} from '@playwright/test';
import {createServer} from 'node:http';
import {readFile,mkdir,rm} from 'node:fs/promises';
import {join,resolve,extname,sep} from 'node:path';
import {temporary,startApp,cleanup} from './helpers.mjs';
import {firefoxOptions} from './firefox.mjs';
const ready=async(page:any)=>{await expect(page.locator('#status')).toHaveText(/^[0-9]+ active$/);await expect(page.locator('#open-button')).toBeEnabled();};
test('native first entry opens once; explicit routes and deletion persist',async({page})=>{
 const root=await temporary();let app:any;
 try {
  const dir=join(root,'new');app=await startApp(dir,[],{freshStart:true});const post=(await app.api()).posts[0];
  await page.goto(app.url);await expect(page).toHaveURL(new RegExp('#/posts/'+post.id+'$'));await ready(page);await expect(page.locator('#post-dialog')).toBeHidden();
  await page.goto(app.url);await ready(page);await expect(page).toHaveURL(/#\/new$/);
  await app.deletePost('followed',post.id);await app.stop();app=await startApp(dir,[],{freshStart:true});
  expect((await app.api()).posts).toHaveLength(0);await page.goto(app.url);await ready(page);await expect(page).toHaveURL(/#\/new$/);
  await app.stop();app=await startApp(join(root,'explicit'),[],{freshStart:true});
  await page.goto(app.url+'/#/library');await ready(page);await expect.poll(async()=>JSON.parse(await readFile(join(root,'explicit','state','posts.json'),'utf8')).initial_post??null).toBeNull();
  await expect(page).toHaveURL(/#\/library$/);await page.goto(app.url);await ready(page);await expect(page).toHaveURL(/#\/new$/);
 } finally {await cleanup(root,app);}
});
test('native initial navigation never replaces a later user choice, even after returning',async({page})=>{
 const root=await temporary();let app:any,release:()=>void=()=>{};let requested=false;
 const gate=new Promise<void>(resolve=>{release=resolve;});
 try {
  app=await startApp(join(root,'app'),[],{freshStart:true});
  await page.route('**/api/commands',async route=>{if(route.request().postDataJSON().type==='take_initial_post'){requested=true;await gate;}await route.continue();});
  await page.goto(app.url);await expect.poll(()=>requested).toBe(true);
  await page.evaluate(()=>{location.hash='#/library';});await expect(page).toHaveURL(/#\/library$/);
  await page.evaluate(()=>{location.hash='#/new';});release();await expect.poll(async()=>JSON.parse(await readFile(join(root,'app','state','posts.json'),'utf8')).initial_post??null).toBeNull();
  await expect(page).toHaveURL(/#\/new$/);
 } finally {release();await cleanup(root,app);}
});
test('Web first run, failed commits, existing/corrupt stores and early navigation',async({browserName})=>{
 const root=await temporary(),assets=resolve('dist/browser');let context:any;
 const server=createServer(async(req,res)=>{try{
  const path=new URL(req.url!,'http://localhost').pathname;
  if(path==='/empty'){res.setHeader('Content-Type','text/html');res.end('<!doctype html><title>Storage fixture</title>');return;}
  const file=resolve(assets,'.'+(path==='/'?'/index.html':path));if(!file.startsWith(assets+sep))throw Error('Invalid path');
  res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.wasm':'application/wasm','.css':'text/css'} as any)[extname(file)]||'application/octet-stream');res.end(await readFile(file));
 }catch{res.writeHead(404);res.end();}});
 const sockets=new Set<any>();server.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));});
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const base='http://127.0.0.1:'+(server.address() as any).port;
 const type={chromium,firefox,webkit}[browserName];
 const launch=async(name:string)=>{
  context=await type.launchPersistentContext(join(root,name),{headless:true,...(browserName==='chromium'?{channel:'chrome'}:browserName==='firefox'?firefoxOptions():{})});
  await context.route('**/*',async(route:any)=>{const u=route.request().url();if(!u.startsWith(base+'/')&&!u.startsWith('blob:'))await route.abort();else await route.continue();});
  return context.pages()[0]||await context.newPage();
 };
 const snapshot=(p:any)=>p.evaluate(()=>window.feedtorrentServices!.execute<any>({kind:'snapshot'}));
 const row=(p:any)=>p.evaluate(async()=>{const db=await new Promise<IDBDatabase>((resolve,reject)=>{const r=indexedDB.open('feedtorrent-browser',1);r.onupgradeneeded=()=>r.result.createObjectStore('state');r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});try{return await new Promise<any>((resolve,reject)=>{const r=db.transaction('state').objectStore('state').get('app');r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});}finally{db.close();}});
 try {
  let page=await launch('fresh');await page.goto(base);await ready(page);let state=await snapshot(page);expect(state.posts).toHaveLength(1);const id=state.posts[0].id;
  await expect(page).toHaveURL(new RegExp('#/posts/'+id+'$'));expect((await row(page)).initial_post).toBeNull();
  expect(state.posts[0].automatic_limit).toBe(8*1024*1024);expect(state.posts[0].mode).toBe('current_catalog');
  await page.reload();await ready(page);expect((await snapshot(page)).posts).toHaveLength(1);
  await page.goto(base);await ready(page);await expect(page).toHaveURL(/#\/new$/);
  await page.evaluate(async(id:string)=>{const s=window.feedtorrentServices!,target={kind:'post',post_kind:'followed',id};const preview=await s.execute<any>({kind:'command',command:{type:'preview_removal',target}});await s.execute({kind:'command',command:{type:'delete_post',post_kind:'followed',id,revision:preview.revision}});},id);
  await page.reload();await ready(page);expect((await snapshot(page)).posts).toHaveLength(0);await expect(page).toHaveURL(/#\/new$/);await context.close();context=null;
  // An initial commit failure leaves no app row; a reload can initialize normally.
  page=await launch('quota');await context.route('**/browser/worker.js',async(route:any)=>{const response=await route.fetch();await route.fulfill({response,body:(await response.text()).replace("case 'save':","case 'save':throw new DOMException('Injected quota','QuotaExceededError');")});});
  await page.goto(base);await expect(page.locator('#status')).toHaveText('Unavailable');expect(await row(page)).toBeUndefined();
  await context.unroute('**/browser/worker.js');await page.reload();await ready(page);await expect(page).toHaveURL(new RegExp('#/posts/'+id+'$'));await context.close();context=null;
  // An existing falsy/corrupt row must not be interpreted as an absent installation.
  for(const [index,value] of [null,undefined,0,false,''].entries()){
   page=await launch('corrupt-'+index);await page.goto(base+'/empty');await page.evaluate(async value=>{const db=await new Promise<IDBDatabase>(resolve=>{const r=indexedDB.open('feedtorrent-browser',1);r.onupgradeneeded=()=>r.result.createObjectStore('state');r.onsuccess=()=>resolve(r.result);});await new Promise<void>((resolve,reject)=>{const tx=db.transaction('state','readwrite');tx.objectStore('state').put(value,'app');tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error);});db.close();},value);
   await page.goto(base);await expect(page.locator('#status')).toHaveText('Unavailable');expect(await row(page)).toBe(value);await context.close();context=null;
  }
  // Capture route intent before the browser adapter finishes its async startup.
  page=await launch('navigation');let release:()=>void=()=>{},requested=false;const gate=new Promise<void>(resolve=>{release=resolve;});
  await context.route('**/browser/feedtorrent.wasm',async(route:any)=>{requested=true;await gate;await route.continue();});
  try {await page.goto(base,{waitUntil:'domcontentloaded'});await expect.poll(()=>requested).toBe(true);await page.evaluate(()=>location.hash='#/library');await page.evaluate(()=>location.hash='#/new');release();await ready(page);await expect.poll(async()=>(await row(page)).initial_post).toBeNull();await expect(page).toHaveURL(/#\/new$/);}
  finally {release();}
  await context.close();context=null;
  page=await launch('explicit');await page.goto(base+'/#/library');await ready(page);await expect.poll(async()=>(await row(page)).initial_post).toBeNull();await expect(page).toHaveURL(/#\/library$/);
  await page.goto(base);await ready(page);await expect(page).toHaveURL(/#\/new$/);
 } finally {if(context)await context.close();for(const socket of sockets)socket.destroy();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true});}
});
