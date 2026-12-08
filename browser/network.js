const hex=bytes=>Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
const unhex=s=>{if(typeof s!=='string'||s.length%2||!/^[a-f0-9]*$/i.test(s))throw Error('Invalid hexadecimal response');return Array.from(s.match(/../g)||[],v=>parseInt(v,16));};
export const publicRecord=v=>({key:unhex(v.key),salt:unhex(v.salt||''),signature:unhex(v.signature),sequence:String(v.sequence),value:unhex(v.value)});
export class Network {
 constructor(storage,settings){this.storage=storage;this.settings=settings;this.controllers=new Set();}
 async request(url,init={},signal){if(this.closed)throw Error('FeedTorrent is closed');const controller=new AbortController();this.controllers.add(controller);const abort=()=>controller.abort(signal.reason);if(signal?.aborted)abort();else signal?.addEventListener('abort',abort,{once:true});const timer=setTimeout(()=>controller.abort(),125000);try{try{const response=await fetch(url,{...init,signal:controller.signal,cache:'no-store',credentials:'omit',referrerPolicy:'no-referrer'});const body=response.ok?await response.text():null;return {ok:response.ok,status:response.status,json:async()=>JSON.parse(body)};}catch(error){throw Object.assign(error,{transient:true});}}finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);this.controllers.delete(controller);}}
 async lookup({key,salt,magnet},signal){const sources=this.settings().browser_gateways;let found=null,available=false,last;const candidates=[];
  if(!sources.length)throw Error('Configure a DHT gateway in Settings');
  await Promise.all(sources.map(async base=>{try{const r=await this.request(`${base}/dht/mutable/${key}?salt=${salt}`,{},signal);if(r.status===404){available=true;return;}if(!r.ok)throw Object.assign(Error(`DHT gateway returned ${r.status}`),{transient:r.status>=500||r.status===408||r.status===429});const response=await r.json();if(response.key!==key||(response.salt||'')!==salt)throw Error('DHT gateway identity mismatch');const record=publicRecord(response);await this.storage.wasm({op:'verify',record,magnet});available=true;
    candidates.push(record);
   }catch(error){last=error;}}));
  if(!available)throw last||Error('DHT gateways unavailable');for(const incoming of candidates){try{found=await this.storage.wasm({op:'select_record',current:found,incoming});}catch(error){throw Object.assign(error,{conflict:true});}}return found;
 }
 async put(record,magnet){const verified=await this.storage.wasm({op:'verify',record,magnet});let confirmed=null,error;
  await Promise.all(this.settings().browser_gateways.map(async base=>{try{const r=await this.request(`${base}/dht/mutable/${hex(record.key)}?salt=${hex(record.salt)}`,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({sequence:record.sequence,signature:hex(record.signature),value:hex(record.value)})});if(!r.ok)throw Object.assign(Error(`DHT publication returned ${r.status}`),{transient:r.status>=500||r.status===408||r.status===429});const result=await r.json();if(!Number.isSafeInteger(result.acknowledged_nodes)||result.acknowledged_nodes<1)throw Object.assign(Error('No DHT nodes acknowledged publication'),{transient:true});const expected=await this.storage.wasm({op:'identity',key:hex(record.key),salt:hex(record.salt)});if(result.target!==expected.id)throw Error('DHT acknowledgement identity mismatch');confirmed=result;}catch(e){error=e;}}));
  if(!confirmed)throw error||Error('No DHT publication gateways configured');return {...confirmed,sequence:verified.sequence};
 }
 close(){this.closed=true;for(const controller of this.controllers)controller.abort();}
}
