import '../initial-post.js';
import {BrowserApp} from './runtime.js';
const app=new BrowserApp();
try{
 await app.start();
 window.feedtorrentServices={capabilities:app.domain.capabilities,execute:app.execute.bind(app),events:app.events.bind(app),asset:app.asset.bind(app),resource:app.resource.bind(app),upload:app.upload.bind(app),storage:app.storageStatus.bind(app)};
 addEventListener('pagehide',event=>{if(!event.persisted)void app.close();});
 await import('../main.js');
}catch(error){const notice=document.getElementById('notice');notice.hidden=false;notice.firstElementChild.textContent=String(error.message||error);document.getElementById('status').textContent='Unavailable';document.getElementById('network').textContent='';await app.close().catch(()=>{});}
