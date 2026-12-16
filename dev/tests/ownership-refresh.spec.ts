import {expect,test} from '@playwright/test';
import {join} from 'node:path';
import {cleanup,startApp,temporary,wait} from './helpers.mjs';

test('recovery completion keeps editor disabled until its fresh draft is loaded',async({page},info)=>{
 const root=await temporary(),app=await startApp(join(root,'app'));let release:(()=>void)|undefined;
 try{
  const password='recovered editor fixture';await app.api('/api/publishing',{action:'create_key',password,confirmation:password});
  const {id}=await app.api('/api/publishing',{action:'create_post',title:'Welcome!'});
  let value=await app.api('/api/publishing',{action:'get_post',id});
  const state=await wait(async()=>{const s=await app.api();return s.publishing.posts.some(p=>p.id===id)&&s;},'own fixture');
  const own=state.publishing.posts.find(p=>p.id===id);own.restoration={phase:'Downloading post…',error:'',retry_at:0,verified:0,total:0};
  let held=false;let requested:()=>void;const request=new Promise<void>(resolve=>requested=resolve);
  await page.addInitScript(()=>{class Events extends EventTarget{onerror=null;close(){}constructor(){super();(window as any).ownershipEvents=this;}}(window as any).EventSource=Events;});
  await page.route('**/api/snapshot',route=>route.fulfill({json:state}));
  await page.route('**/api/publishing',async route=>{const c=route.request().postDataJSON();
   if(c.action==='get_post'){if(held){requested();await new Promise<void>(resolve=>release=resolve);}return route.fulfill({json:value});}
   if(c.action==='save_draft'){expect(c.revision).toBe(own.revision);value={...value,draft:c.draft,revision:c.revision+1};return route.fulfill({json:{revision:value.revision}});}
   return route.fallback();
  });
  await page.goto(app.url+'/#/own/'+id);const body=page.locator('#own-body');await expect(body).toBeDisabled();
  await expect(page.locator('#own-title')).toHaveValue('Welcome!');
  held=true;own.revision++;own.published_revision=own.revision;delete own.restoration;
  value={...value,revision:own.revision,draft:{root:1,pages:[{id:1,title:'Welcome!',body:'Recovered published content',entries:[]}]}};
  await page.evaluate(s=>(window as any).ownershipEvents.dispatchEvent(new MessageEvent('snapshot',{data:JSON.stringify(s)})),state);
  await expect(body).toBeDisabled({timeout:1500});await request;release!();held=false;
  await expect(body).toHaveValue('Recovered published content');await expect(body).toBeEnabled();
  await body.fill('Immediate local edit');await expect.poll(()=>value.draft.pages[0].body).toBe('Immediate local edit');
  await page.setViewportSize({width:320,height:740});await expect(body).toHaveValue('Immediate local edit');
  await page.screenshot({path:info.outputPath('recovered-editor-mobile.png'),animations:'disabled'});
 }finally{release?.();await cleanup(root,app);}
});


test('importing only an identity refreshes authorship without changing sidebar rows',async({page})=>{
 const root=await temporary(),app=await startApp(join(root,'app'));
 try{
  const state=await app.api(),id='74'.repeat(20);
  state.posts=[{id,name:'Welcome!',magnet:'magnet:?xs=urn:btpk:'+'73'.repeat(32),mode:'current_catalog',head:null,available:null,state:'Following',error:'',catalogs:[]}];
  state.publishing.posts=[];state.editable_posts=[];
  state.organization.nodes=[{key:'followed:'+id,parent:null,archived:false}];
  await page.addInitScript(()=>{class Events extends EventTarget{onerror=null;close(){}constructor(){super();(window as any).ownershipEvents=this;}}(window as any).EventSource=Events;});
  await page.route('**/api/snapshot',route=>route.fulfill({json:state}));await page.goto(app.url+'/#/library');
  const row=page.locator('#post-tree .post-row');await expect(row).toHaveCount(1);await expect(row.getByRole('img',{name:'Followed post',exact:true})).toBeVisible();
  const publish=()=>page.evaluate(s=>(window as any).ownershipEvents.dispatchEvent(new MessageEvent('snapshot',{data:JSON.stringify(s)})),state);
  state.editable_posts=[id];await publish();await expect(row.getByRole('img',{name:'Your post',exact:true})).toBeVisible();await expect(row).toHaveCount(1);
  state.editable_posts=[];await publish();await expect(row.getByRole('img',{name:'Followed post',exact:true})).toBeVisible();
 }finally{await cleanup(root,app);}
});
