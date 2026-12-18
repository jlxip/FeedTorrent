import WebTorrent,{Buffer,parseTorrent} from './webtorrent.js';
const once=(target,event)=>new Promise((resolve,reject)=>{const cleanup=()=>{target.off('error',fail);target.off(event,done);target.off('close',closed);},done=value=>{cleanup();resolve(value);},fail=error=>{cleanup();reject(error);},closed=()=>fail(Error('Torrent was stopped'));target.once(event,done);target.once('error',fail);target.once('close',closed);});
export class Transfers {
 constructor(storage,records,settings,save,changed,retained={},claim=async()=>{}){this.claim=claim;this.retained=retained;this.storage=storage;this.records=records;this.settings=settings;this.save=save;this.changed=changed;this.authorizations={};this.live=new Map();this.opening=new Map();this.pendingPaused=new Map();this.closed=false;
  const self=this;this.Store=class {
   constructor(length,options){this.hash=options.torrent.infoHash;this.length=length;this.chunkLength=length;this.total=options.length;this.closed=false;}
   put(index,bytes,cb){self.storage.call({op:'put',hash:this.hash,index,data:new Uint8Array(bytes)}).then(()=>cb(null),cb);}
   get(index,options,cb){if(typeof options==='function'){cb=options;options={};}if(this.closed){cb(Error('Store is closed'));return;}const total=Math.min(this.length,this.total-index*this.length),offset=options.offset||0,length=options.length??total-offset;
    if(!Number.isInteger(index)||index<0||offset<0||length<0||offset+length>total){cb(Error('Invalid piece range'));return;}
    self.storage.call({op:'get',hash:this.hash,index,offset,length}).then(bytes=>cb(null,Buffer.from(bytes)),cb);}
   close(cb){this.closed=true;queueMicrotask(()=>cb?.(null));}
   destroy(cb){this.close(cb);}
  };
  this.client=new WebTorrent({dht:false,lsd:false,webSeeds:false,tracker:{rtcConfig:this.rtcConfig()}});this.client.on('error',error=>{this.error=String(error.message||error);changed();});
 }
 rtcConfig(){const server=this.settings().webtorrent_stun_server;return {iceServers:server?[{urls:'stun:'+server}]:[]};}
 async configure(previous){this.client.tracker={rtcConfig:this.rtcConfig()};const changed=JSON.stringify(previous.webtorrent_trackers)!==JSON.stringify(this.settings().webtorrent_trackers);
  for(const [id,torrent] of this.live){const discovery=torrent.discovery;if(!discovery?.tracker||discovery.destroyed)continue;
   discovery._trackerOpts={...(discovery._trackerOpts||{}),rtcConfig:this.rtcConfig()};discovery.tracker._rtcConfig=this.rtcConfig();
   if(changed){await new Promise(resolve=>discovery.tracker.destroy(()=>resolve()));if(torrent.destroyed||discovery.destroyed)continue;const record=this.records[id];discovery._announce=[...new Set([...(record?.sourceTrackers||[]),...this.settings().webtorrent_trackers])];discovery.tracker=discovery._createTracker();}else discovery.tracker.update();
  }
 }
 restore(){
  for(const record of Object.values(this.records)){
   delete record.cachedFiles;
   if(!record.active&&record.metainfo)this.pendingPaused.set(record,Symbol());
  }
 }
 openActive(){
  for(const record of Object.values(this.records)){
   if(record.active&&!this.live.has(record.id))void this.open(record).catch(error=>this.failed(record,error));
  }
 }
 verifyPaused(){
  this.verifyingPaused??=this.scanPaused().finally(()=>{this.verifyingPaused=null;});
  return this.verifyingPaused;
 }
 async scanPaused(){
  for(const [record,version] of this.pendingPaused){
   if(this.closed)break;
   const {id,metainfo}=record;
   const current=()=>!this.closed&&this.pendingPaused.get(record)===version&&this.records[id]===record&&!record.active&&record.metainfo===metainfo;
   let completed=false;
   try{
    let first=true;
    while(current()){
     const result=await this.storage.call({op:'cached_step',id,metainfo:first?metainfo:undefined});
     first=false;
     if(!result)continue;
     completed=true;
     if(current()){
      record.meta=result.meta;
      record.cachedFiles=result.files;
     }
     break;
    }
   }catch(error){if(current())this.failed(record,error);}
   finally{
    if(!completed&&!this.closed)await this.storage.call({op:'cancel_cached',id}).catch(()=>{});
    if(this.pendingPaused.get(record)===version){
     this.pendingPaused.delete(record);
     if(!this.closed)this.changed();
    }
   }
  }
 }
 failed(record,error){record.error=String(error.message||error);this.changed();}
 async add(input,{permission='explicit',pinned=true,owner,origin,operation}={}){let meta,uri;if(typeof input==='string'){const value=await this.storage.wasm({op:'inspect',uri:input});if(value.kind!=='torrent')throw Error('Use Follow for a post magnet');uri=value.uri;meta={id:value.id};}else{meta=await this.storage.wasm({op:'inspect_torrent',data:Array.from(input)});}
  const parsed=await parseTorrent(typeof input==='string'?uri:Buffer.from(input));const sourceTrackers=parsed.announce||[];
  await this.claim({id:meta.id,owner:owner||null,origin:origin||null,operation});
  let record=this.records[meta.id];if(!record&&this.retained[meta.id]){record=this.records[meta.id]={...this.retained[meta.id],active:true,payload_enabled:false,permission,pinned,owners:owner?[owner]:[],error:''};delete this.retained[meta.id];}if(!record){record=this.records[meta.id]={id:meta.id,uri,metainfo:typeof input==='string'?null:new Uint8Array(input),name:meta.name||meta.id,active:true,payload_enabled:false,permission,pinned,owners:owner?[owner]:[],error:'',kind:meta.catalog?'catalog':'torrent',sourceTrackers};}
  else{if(owner&&!record.owners.includes(owner))record.owners.push(owner);if(pinned)record.pinned=true;if(permission==='explicit'||permission==='recovery'&&record.permission==='policy')record.permission=permission;}
  await this.save();if(record.active)void this.open(record).catch(error=>this.failed(record,error));return record;
 }
 async open(record){if(this.opening.has(record.id))return this.opening.get(record.id);if(this.live.has(record.id)){const torrent=this.live.get(record.id);if(torrent.ready&&record.meta&&record.permission==='explicit'&&!record.payload_enabled)await this.enablePayload(record,torrent);return torrent;}
  const pending=(async()=>{if(this.closed)throw Error('Transfer engine closed');record.error='';const torrent=this.client.add(record.metainfo?Buffer.from(record.metainfo):record.uri,{announce:this.settings().webtorrent_trackers,store:this.Store,storeCacheSlots:4,skipVerify:false,destroyStoreOnDestroy:false,deselect:true});
   this.live.set(record.id,torrent);torrent.on('error',error=>{this.live.delete(record.id);this.failed(record,error);});torrent.on('warning',error=>{if(!/^Connection error:/.test(String(error.message||error)))record.warning=String(error.message||error);this.changed();});
   torrent.on('wire',wire=>{wire.on('error',()=>{});this.changed();});torrent.on('done',()=>this.changed());torrent.on('download',()=>this.changed());torrent.on('upload',()=>this.changed());
   // Metadata may arrive before the first ready event. Hold payload until inspection.
   torrent.on('metadata',()=>{if(torrent.private){record.active=false;record.error='Private torrents are not supported in the browser';torrent.emit('error',Error(record.error));torrent.destroy();void this.save();}});
   if(!torrent.ready)await once(torrent,'ready');
   if(torrent.private)throw Error('Private torrents are not supported in the browser');
   const meta=await this.storage.wasm({op:'inspect_torrent',data:Array.from(torrent.torrentFile)});
   if(meta.id!==record.id)throw Error('Torrent identity mismatch');
   record.metainfo=new Uint8Array(torrent.torrentFile);record.name=torrent.name;record.kind=meta.catalog?'catalog':'torrent';record.meta=meta;record.error='';
   await this.save();
   if(record.payload_enabled||record.permission==='explicit')await this.enablePayload(record,torrent);
   this.changed();return torrent;
  })();this.opening.set(record.id,pending);try{return await pending;}finally{this.opening.delete(record.id);}
 }
 async pause(id){const record=this.record(id);record.active=false;await this.save();await this.stop(id);this.changed();}
 async enablePayload(record,torrent){
  if(this.closed||!record.active||torrent.destroyed)throw Error('Torrent is paused or stopped');
  if(!torrent.ready||!record.meta)throw Error('Torrent metadata has not been validated');
  const previous=record.payload_enabled;record.payload_enabled=true;
  try{await this.save();}catch(error){record.payload_enabled=previous;throw error;}
  if(this.closed||!record.active||torrent.destroyed)throw Error('Torrent is paused or stopped');
  if(torrent.pieces.length)torrent.select(0,torrent.pieces.length-1);
 }
 async resume(id){
  const record=this.record(id),checking=this.pendingPaused.delete(record);
  const previous={active:record.active,permission:record.permission};
  record.active=true;record.permission='explicit';
  try{await this.save();}catch(error){
   Object.assign(record,previous);
   if(checking&&!this.closed&&this.records[id]===record){
    this.pendingPaused.set(record,Symbol());
    void this.verifyPaused();
   }
   throw error;
  }
  const torrent=await this.open(record);await this.enablePayload(record,torrent);this.changed();
 }
 record(id){const record=this.records[id];if(!record)throw Error('Torrent unavailable');return record;}
 async cached(record){this.pendingPaused.delete(record);record.meta||=await this.storage.wasm({op:'inspect_torrent',data:Array.from(record.metainfo)});record.cachedFiles=await this.storage.call({op:'cached',metainfo:record.metainfo});return record.cachedFiles;}
 async stop(id){const torrent=this.live.get(id);this.live.delete(id);if(torrent&&!torrent.destroyed)await new Promise(resolve=>torrent.destroy({destroyStore:false},()=>resolve()));const record=this.records[id];if(record?.metainfo)await this.cached(record);}
 async remove(id,deleteFiles){await this.stop(id);if(!deleteFiles)this.retained[id]=this.record(id);else delete this.retained[id];delete this.records[id];await this.save();if(deleteFiles)await this.storage.call({op:'delete',hash:id});this.changed();}
 view(record){const torrent=this.live.get(record.id),files=torrent?.files||record.cachedFiles||[],verified=Math.max(0,torrent?.downloaded??files.reduce((sum,f)=>sum+(f.verified||0),0)),total=torrent?.length??record.meta?.total??0,ready=torrent?.done??(files.length>0&&files.every(f=>f.ready));
  const permission=record.payload_enabled||record.permission==='explicit'||record.permission==='recovery'?'granted':this.authorizations[record.id]||'pending';
  const state=record.error?'Error':!record.active?(this.pendingPaused.has(record)?'Checking':'Paused'):!record.payload_enabled&&permission==='not_requested'?'Not downloaded':!files.length?'Waiting for metadata':!torrent?.ready?'Checking':!record.payload_enabled?(permission==='required'?'Awaiting approval':permission==='not_requested'?'Not downloaded':'Checking'):ready?'Seeding':'Downloading';
  return {id:record.id,name:record.name||record.id,state,error:record.error||'',warning:record.warning||'',active:record.active,verified,total,progress:total?verified/total:ready?1:0,down:Math.max(0,Math.floor(torrent?.downloadSpeed||0)),up:Math.max(0,Math.floor(torrent?.uploadSpeed||0)),peers:torrent?.numPeers||0,files:files.map(f=>({name:f.path||f.name,length:f.length,verified:Math.max(0,f.downloaded??f.verified??0),ready:(f.downloaded??f.verified)===f.length})),save_path:'',held:!record.payload_enabled,approval_size:!record.payload_enabled&&files.length?total:null,kind:record.kind,post:record.owners[0]||null,pinned:record.pinned,protected_by:record.owners,used_by:record.owners,is_private:false};
 }
 async file(id,index){const torrent=this.live.get(id);if(!torrent){const record=this.record(id);if(!record.metainfo)throw Error('Waiting for torrent metadata');return this.storage.call({op:'read_cached',metainfo:record.metainfo,index});}if(!torrent.ready)throw Error('File is not downloaded and verified');const file=torrent.files[index];if(!file||file.downloaded!==file.length)throw Error('File is not downloaded and verified');return file.blob();}
 async bytes(id,index,limit=8*1024*1024){const record=this.record(id);if(!this.live.has(id)){if(!record.metainfo)throw Error('Waiting for torrent metadata');return new Uint8Array(await (await this.storage.call({op:'read_cached',metainfo:record.metainfo,index,limit})).arrayBuffer());}const blob=await this.file(id,index);if(blob.size>limit)throw Error('Content metadata exceeds limit');return new Uint8Array(await blob.arrayBuffer());}
 async seed(pack,owner,operation){const meta=await this.storage.wasm({op:'inspect_torrent',data:pack.metainfo});
  const existing=this.records[meta.id];if(existing&&!existing.active){if((await this.cached(existing)).some(file=>!file.ready))throw Error('Published files are not downloaded and verified');return existing;}
  // The protocol builder uses 16 KiB pieces for its generated torrents.
  const pieceLength=meta.piece_length||16384;
  await this.storage.call({op:'prepare',metainfo:new Uint8Array(pack.metainfo),pieceLength,files:pack.files});
  const record=await this.add(new Uint8Array(pack.metainfo),{permission:'explicit',pinned:false,owner,operation});if(!record.active){const files=await this.cached(record);if(!files.every(file=>file.ready))throw Error('Published files are not downloaded and verified');return record;}const torrent=await this.open(record);if(!torrent.done)await once(torrent,'done');return record;
 }
 async close(){this.closed=true;await new Promise(resolve=>this.client.destroy(()=>resolve()));this.live.clear();}
}
