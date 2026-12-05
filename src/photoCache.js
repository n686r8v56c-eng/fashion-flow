import {openLocalDatabase,transaction} from './sync/localDatabase.js';
let database;const urls=new Map(),pending=new Map();
const getDb=()=>database||(database=openLocalDatabase('fashion-photo-cache-v1').catch(e=>{database=null;throw e}));
const validBlob=b=>b instanceof Blob&&b.size>0;
export async function verifyPhoto(client,owner,path,fallback){
 if(typeof path!=='string'||!path.startsWith(owner+'/'))throw Error('계정 사진 경로 확인 필요');
 const bucket=client.storage.from('wardrobe'),key=JSON.stringify([owner,path]);
 const db=await getDb();let local=await transaction(db,['assets'],'readonly',tx=>tx.objectStore('assets').get(key));
 if(!validBlob(local)&&validBlob(fallback))local=fallback;
 let remote=await bucket.download(path);
 if(!remote.error&&validBlob(remote.data)){if(!validBlob(local))await transaction(db,['assets'],'readwrite',tx=>tx.objectStore('assets').put(remote.data,key));return 'verified';}
 const error=remote.error;const code=String(error?.statusCode||error?.status||'');
 if(!error||!(/^(404|not_found|NoSuchKey)$/i.test(code)||/object not found|no such key/i.test(error.message||'')))throw Error(error?.message||'서버 사진 읽기 실패');
 if(!validBlob(local))throw Error('서버 사진 누락 · 기존 기기 원본 필요');
 const result=await bucket.upload(path,local,{upsert:false,contentType:local.type||'application/octet-stream'});
 if(result.error&&String(result.error.statusCode||result.error.status)!=='409'&&result.error.error!=='Duplicate')throw result.error;
 remote=await bucket.download(path);if(remote.error||!validBlob(remote.data))throw Error('복구 후 서버 읽기 검증 실패');
 return 'repaired';
}
export async function auditPhotoPaths(client,owner,paths,onProgress=()=>{}){
 const unique=[...new Set(paths)].filter(p=>typeof p==='string'&&p.startsWith(owner+'/'));const result={total:unique.length,checked:0,repaired:0,failed:0};onProgress({...result});
 for(const path of unique){try{if(await verifyPhoto(client,owner,path)==='repaired')result.repaired++;result.checked++}catch{result.failed++}onProgress({...result})}return result;
}

export async function cachedPhoto(client,path){
 const {data:{session}}=await client.auth.getSession();const owner=session?.user?.id;
 if(!owner)return null;
 const key=JSON.stringify([owner,path]);if(urls.has(key))return urls.get(key);if(pending.has(key))return pending.get(key);
 const work=(async()=>{let db,blob;try{db=await(getDb());blob=await transaction(db,['assets'],'readonly',tx=>tx.objectStore('assets').get(key))}catch{}
  if(!validBlob(blob)){let data,error;for(let attempt=0;attempt<3;attempt++){({data,error}=await client.storage.from('wardrobe').download(path));if(!error&&validBlob(data))break;if(attempt<2)await new Promise(r=>setTimeout(r,300*(attempt+1)))}if(error||!validBlob(data))throw error||Error('빈 사진 파일');blob=data;if(db)try{await transaction(db,['assets'],'readwrite',tx=>tx.objectStore('assets').put(blob,key))}catch{}}
  const url=URL.createObjectURL(blob);urls.set(key,url);return url;
 })();pending.set(key,work);try{return await work}finally{pending.delete(key)}
}
export function clearPhotoUrls(){for(const url of urls.values())URL.revokeObjectURL(url);urls.clear()}
export async function compressPhoto(file){
 const url=URL.createObjectURL(file);
 try{const image=new Image();await new Promise((resolve,reject)=>{image.onload=resolve;image.onerror=()=>reject(Error('사진을 읽지 못했어요.'));image.src=url});
  const scale=Math.min(1,1200/Math.max(image.naturalWidth,image.naturalHeight));
  if(scale===1&&file.size<=250*1024)return file;
  const canvas=document.createElement('canvas');canvas.width=Math.max(1,Math.round(image.naturalWidth*scale));canvas.height=Math.max(1,Math.round(image.naturalHeight*scale));canvas.getContext('2d').drawImage(image,0,0,canvas.width,canvas.height);
  // Preserve alpha for cut-out wardrobe images used on the outfit canvas.
  const type=/image\/(png|webp)/.test(file.type)?'image/png':'image/jpeg';
  const blob=await new Promise(resolve=>canvas.toBlob(resolve,type,.78));if(!blob)throw Error('사진 압축에 실패했어요.');return blob.size<file.size||scale<1?blob:file;
 }finally{URL.revokeObjectURL(url)}
}
