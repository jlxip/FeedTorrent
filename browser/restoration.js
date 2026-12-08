export class Restorations {
 constructor(app){this.app=app;this.running=new Map();}
 async job(id){return this.app.storage.wasm({op:'app_restore_job',id});}
 async change(job,action,extra={}){return this.app.serializeCore(async()=>{
  const candidate=await this.app.storage.wasm({op:'app_restore_prepare',id:job.id,revision:job.revision,action,now:Date.now(),...extra});
  await this.app.persistCandidate(candidate);this.app.changed();return candidate.reply;
 });}
 pump(){if(this.app.closed)return;for(const post of this.app.domain.publishing.posts){
  if(this.running.size>=2)break;
  if(!post.restoration||post.restoration.retry_at>Date.now()||this.running.has(post.id))continue;
  const promise=this.perform(post.id).catch(error=>this.app.warning(error)).finally(()=>{this.running.delete(post.id);this.app.changed();});this.running.set(post.id,promise);
 }}
 async perform(id){const app=this.app;let job=await this.job(id);if(!job)return;
  try{
   const uri=new URL(job.magnet);let record=null;
   try{record=await app.network.lookup({key:uri.searchParams.get('xs').slice('urn:btpk:'.length),salt:uri.searchParams.get('s')||'',magnet:job.magnet});}
   catch(error){if(error.conflict)throw error;} // A verified backup pointer remains useful offline.
   if(app.closed)return;await this.change(job,'begin',{record});
   for(;;){
    if(app.closed)return;job=await this.job(id);if(!job)return;if(!job.next)throw Error('Recovery has no pending catalog');
    const {hash,metainfo}=job.next;
    const record=await app.transfers.add(metainfo?new Uint8Array(metainfo):`magnet:?xt=urn:btih:${hash}`,{authorized:false,pinned:false,owner:'restoring:'+id});
    if(!record.active)throw Error('Catalog is paused; resume it in Library');
    const torrent=await app.transfers.open(record);
    if(!record.meta?.catalog)throw Error('Invalid post catalog');
    record.authorized=true;await app.save();torrent.select(0,torrent.pieces.length-1);
    while(!torrent.done){
     if(app.closed)return;if(!await this.job(id))return;
     if(!record.active||torrent.destroyed||record.error)throw Error(record.error||'Catalog transfer stopped; resume it in Library');
     await new Promise(resolve=>setTimeout(resolve,250));
    }
    const files=await app.storage.call({op:'restore_sources',owner:id,metainfo:record.metainfo});
    if(app.closed)return;
    const result=await this.change(job,'catalog',{package:{metainfo:Array.from(record.metainfo),files}});
    if(result.complete){await app.reconcile();return;}
   }
  }catch(error){if(app.closed||!await this.job(id))return;await this.change(job,'error',{error:String(error.message||error)});}
 }
}
