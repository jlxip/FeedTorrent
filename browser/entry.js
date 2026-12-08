import '../initial-post.js';
import {BrowserApp} from './runtime.js';
import {registerFullReset} from './reset.js';
const app=new BrowserApp();
const notice=error=>{const notice=document.getElementById('notice');notice.hidden=false;notice.firstElementChild.textContent=String(error.message||error);document.getElementById('status').textContent='Unavailable';document.getElementById('network').textContent='';};
const resetting=registerFullReset(app,notice);
addEventListener('pagehide',event=>{if(!event.persisted)void app.close().catch(()=>{});});
try{
 await app.start();
 if(!resetting()){
  window.feedtorrentServices={capabilities:app.domain.capabilities,execute:app.execute.bind(app),events:app.events.bind(app),asset:app.asset.bind(app),resource:app.resource.bind(app),upload:app.upload.bind(app),storage:app.storageStatus.bind(app)};
  await import('../main.js');
 }
}catch(error){if(!resetting())notice(error);await app.close({retainOwner:resetting()&&app.owner}).catch(()=>{});}
