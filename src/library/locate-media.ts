import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import type {Jobs} from './jobs.ts';
import {assert} from '../shared/project.ts';

async function fingerprint(file:string, before:fs.Stats, job:any) {
  const hash=createHash('sha256');
  for await(const chunk of fs.createReadStream(file)){
    assert(job.status!=='cancelled','Search cancelled');
    hash.update(chunk);
  }
  const after=await fs.promises.stat(file);
  if(after.dev!==before.dev||after.ino!==before.ino||after.size!==before.size||
     after.mtimeMs!==before.mtimeMs||after.ctimeMs!==before.ctimeMs)return null;
  return hash.digest('hex');
}

export async function locateMedia(jobs:Jobs, job:any) {
  const {db,ops}=jobs;
  const anchor=db.get(job.options.sourceId,'source');
  const chosen=await fs.promises.realpath(job.options.path);
  const chosenStat=await fs.promises.stat(chosen);
  assert(chosenStat.isDirectory()||chosenStat.isFile(),'Choose a regular file or folder');
  const missing=new Map<number,Map<string,string[]>>();
  const counts={reconnected:0,remaining:0,unreadable:0};
  job.result=counts;
  jobs.update(job,'Checking known locations',0);

  // Only current asset sources count. Old source versions and provisional aliases
  // can share a digest, but have no independently missing item in the library.
  const page=db.db.prepare(`SELECT s.id FROM records s WHERE s.kind='source' AND s.id>?
    AND json_extract(s.data,'$.status')='verified' AND EXISTS (
      SELECT 1 FROM records a WHERE a.kind='asset' AND json_extract(a.data,'$.sourceId')=s.id
      AND NOT coalesce(json_extract(a.data,'$.purged'),0))
    ORDER BY s.id LIMIT 100`);
  let cursor='';
  for(;;){
    assert(job.status!=='cancelled','Search cancelled');
    const rows=page.all(cursor);
    if(!rows.length)break;
    for(const row of rows){
      cursor=String(row.id);
      const source=db.get(cursor);
      if(ops.location(source)||!source.hash)continue;
      let bucket=missing.get(source.size);
      if(!bucket){bucket=new Map();missing.set(source.size,bucket);}
      const ids=bucket.get(source.hash)||[];
      ids.push(source.id);bucket.set(source.hash,ids);
      counts.remaining++;
    }
    await new Promise(resolve=>setImmediate(resolve));
  }

  let lastUpdate=0;
  async function match(file:string,stat:fs.Stats,selected=false){
    const bucket=missing.get(stat.size);
    if(selected)assert(stat.size===anchor.size,'Selected file does not match the missing original');
    if(!bucket&&!selected)return;
    const digest=await fingerprint(file,stat,job);
    if(selected)assert(digest===anchor.hash,'Selected file does not match the missing original');
    const ids=digest&&bucket?.get(digest);
    if(!ids||!bucket||!digest)return;
    assert(job.status!=='cancelled','Search cancelled');
    db.transaction('Locate original media','agent',()=>{
      for(const id of ids){
        const source=db.get(id,'source');
        db.put('source',{...source,locations:[file,...source.locations.filter((p:string)=>p!==file)],
          locationTimes:{...source.locationTimes,[file]:stat.mtimeMs},availability:'available'});
      }
    },false);
    counts.reconnected+=ids.length;
    counts.remaining-=ids.length;
    bucket.delete(digest);
    if(!bucket.size)missing.delete(stat.size);
  }

  if(chosenStat.isFile())await match(chosen,chosenStat,true);
  const root=chosenStat.isDirectory()?chosen:path.dirname(chosen);
  const folders=[root];
  while(folders.length&&missing.size){
    const folder=folders.pop()!;
    try{
      const entries=await fs.promises.opendir(folder);
      for await(const entry of entries){
        assert(job.status!=='cancelled','Search cancelled');
        if(!missing.size)break;
        if(Date.now()-lastUpdate>500){
          jobs.update(job,'Searching for matching originals',0);
          lastUpdate=Date.now();
        }
        const file=path.join(folder,entry.name);
        if(entry.isDirectory())folders.push(file);
        else if(entry.isFile()&&file!==chosen){
          try{await match(file,await fs.promises.stat(file));}
          catch(error){if(!unreadable(error))throw error;counts.unreadable++;}
        }
      }
    }catch(error){if(folder===root||!unreadable(error))throw error;counts.unreadable++;}
  }
}

function unreadable(error:unknown){
  return ['ENOENT','ENOTDIR','EACCES','EPERM','EBUSY','EIO'].includes((error as NodeJS.ErrnoException).code||'');
}
