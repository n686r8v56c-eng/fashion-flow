// Explicit, additive snapshot backup for separate device stores. Never clears or overwrites originals.
import {transaction} from './localDatabase.js';
const COLLECTION='genre-device-backup-v1';
export const BACKUP_SOURCES=[
 {id:'studio',label:'STUDIO FLOW',db:'fashion-studio-flow-local-v1',store:'projects',inline:true,scope:'device'},
 {id:'shoot',label:'SHOOT FLOW',db:'shoot-flow-local-v1',store:'projects',inline:true,scope:'device'},
 {id:'pet',label:'PET WEAR STUDIO',db:'pet-wear-studio-v1',store:'products',inline:true,scope:'device'},
 {id:'detail',label:'DETAIL LAB',db:'fashion-detail-lab-v1',store:'userData',scope:'detail'},
 {id:'checklist',label:'CLOSET 체크리스트 사진',db:'closet-checklist-photos-v1',store:'photos',scope:'checklist'},
 {id:'palette',label:'CLOSET 코디 팔레트',db:'fashion-outfit-palettes-v1',store:'palettes',inline:true,scope:'owner'},
 {id:'archive',label:'전체 장르 아카이브 설정',scope:'settings'}
];
const digest=async bytes=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
const hashText=s=>digest(new TextEncoder().encode(s));
async function canonical(value){
 if(value instanceof Blob)return {blob:await digest(await value.arrayBuffer()),type:value.type,size:value.size};
 if(value instanceof Date)return {date:value.toISOString()};
 if(Array.isArray(value))return Promise.all(value.map(canonical));
 if(value&&typeof value==='object'){const obj={};for(const k of Object.keys(value).sort())obj[k]=await canonical(value[k]);return obj}
 return value;
}
const hashValue=async value=>hashText(JSON.stringify(await canonical(value)));
function ownerMatches(s,key,value,owner){
 if(s.scope==='device')return (!value?.userId||value.userId===owner)&&(!value?.user_id||value.user_id===owner);
 if(s.scope==='detail')return key==='user:'+owner;
 if(s.scope==='checklist'){try{return JSON.parse(key)[0]===owner}catch{return false}}
 if(s.scope==='owner')return value?.userId===owner;
 return key==='fashion-flow-archived-genres-v1:'+owner;
}
function openSource(s,create=false){
 return new Promise((resolve,reject)=>{let missing=false;const req=indexedDB.open(s.db,1);
 req.onupgradeneeded=()=>{if(!create){missing=true;req.transaction.abort();return}if(!req.result.objectStoreNames.contains(s.store))req.result.createObjectStore(s.store,s.inline?{keyPath:'id'}:undefined)};
 req.onsuccess=()=>{const db=req.result;if(!db.objectStoreNames.contains(s.store)){db.close();reject(Error('저장소 구조 확인 필요'));return}resolve(db)};
 req.onerror=()=>missing?resolve(null):reject(req.error);req.onblocked=()=>reject(Error('다른 탭에서 저장소 사용 중'))});
}
async function readSource(s,owner){
 if(s.scope==='settings'){const key='fashion-flow-archived-genres-v1:'+owner,value=localStorage.getItem(key);return value===null?[]:[{key,value}]}
 const db=await openSource(s);if(!db)return [];
 try{return await transaction(db,[s.store],'readonly',tx=>{const rows=[],req=tx.objectStore(s.store).openCursor();req.onsuccess=()=>{const cursor=req.result;if(!cursor)return;if(ownerMatches(s,cursor.primaryKey,cursor.value,owner))rows.push({key:cursor.primaryKey,value:cursor.value});cursor.continue()};return()=>rows})}finally{db.close()}
}
async function restoreMissing(s,owner,key,value){
 if(!ownerMatches(s,key,value,owner))throw Error('계정 불일치');
 if(s.scope==='settings'){if(localStorage.getItem(key)!==null)return false;localStorage.setItem(key,value);return true}
 const db=await openSource(s,true);
 try{return await transaction(db,[s.store],'readwrite',tx=>{const store=tx.objectStore(s.store);let added=false;const req=store.getKey(key);req.onsuccess=()=>{if(req.result!==undefined)return;if(s.inline&&value?.id!==key){tx.abort();return}const write=s.inline?store.add(value):store.add(value,key);write.onsuccess=()=>{added=true}};return()=>added})}finally{db.close()}
}
// Unscoped legacy stores are claimed only after explicit consent on this device.
function checkClaim(owner){const key='fashion-genre-backup-owner-v1',prior=localStorage.getItem(key);if(prior&&prior!==owner)throw Error('이 기기의 별도 장르 자료는 다른 계정에 연결되어 있어요. 기존 계정에서 실행해 주세요.');localStorage.setItem(key,owner)}
export async function collectDeviceBackup(owner){
 const output=[];for(const s of BACKUP_SOURCES){try{output.push({source:s.id,rows:await readSource(s,owner)})}catch(e){output.push({source:s.id,error:e.message,rows:[]})}}return output;
}
export async function backupGenres(engine,progress){
 const owner=engine.userId;checkClaim(owner);await engine.sync();
 const existing=new Set((await engine.list(COLLECTION)).map(x=>x.id));
 const collected=await collectDeviceBackup(owner),results=[];
 for(const group of collected){const s=BACKUP_SOURCES.find(x=>x.id===group.source),row={label:s.label,total:group.rows.length,done:0,failed:0,error:group.error||''};results.push(row);progress(results.map(x=>({...x})));
  for(const item of group.rows){try{const keyHash=await hashValue(item.key),version=await hashValue(item.value),id=s.id+'-'+keyHash+'-'+version;
   if(!existing.has(id)){await engine.save(COLLECTION,{id,source:s.id,key:item.key,value:item.value,version,owner,savedAt:new Date().toISOString()});existing.add(id)}
   row.done++;
  }catch(e){row.failed++;row.error=e.message}progress(results.map(x=>({...x})))}
 }
 await engine.sync();
 // Local queue acknowledgements are not an independent server restore verification.
 const status=engine.getStatus();return {results,pending:status.pending,conflicts:status.conflicts,phase:status.phase,message:status.message};
}
export async function restoreGenres(engine,progress){
 const owner=engine.userId;checkClaim(owner);await engine.sync();const status=engine.getStatus();if(status.phase!=='synced'||status.conflicts||status.pending)throw Error('서버 동기화를 먼저 완료해 주세요.');
 const snapshots=(await engine.list(COLLECTION)).filter(x=>x.owner===owner),results=[];
 for(const s of BACKUP_SOURCES){const latest=new Map();for(const x of snapshots.filter(x=>x.source===s.id)){const k=JSON.stringify(x.key),prior=latest.get(k);if(!prior||String(x.savedAt)>String(prior.savedAt))latest.set(k,x)}
 const row={label:s.label,total:latest.size,done:0,skipped:0,failed:0,error:''};results.push(row);progress(results.map(x=>({...x})));
 for(const x of latest.values()){try{if(await hashValue(x.value)!==x.version)throw Error('백업 내용 검증 불일치');if(await restoreMissing(s,owner,x.key,x.value))row.done++;else row.skipped++}catch(e){row.failed++;row.error=e.message}progress(results.map(x=>({...x})))}
 }return results;
}
