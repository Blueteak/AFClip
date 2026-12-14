import runtimeInfo from '../shared/runtime.cjs';
import lifecycle from '../shared/lifecycle.cjs';
lifecycle.assertAvailable();
let serviceReady=false;
await lifecycle.register('engine',{busy:()=>!serviceReady||!!active||generations.active.size>0||collecting>0||requests>0,close:()=>{for(const s of subscribers.keys())s.end();server.close(()=>process.exit(0));server.closeIdleConnections();}});
import {openPreview} from '../gui/open-preview.ts';
import {Generations} from './generation.ts';
import {inspectProject} from './inspect.ts';
import {projectChanges} from '../shared/cli-output.ts';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {randomBytes,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {ProjectState,atomicJSON} from './state.ts';
import {inspectMedia,importGraphic,graphicSignature,snapshotGraphic,reloadAssetMetadata,importBuiltin} from './probe.ts';
import {checkpoint,listCheckpoints,restoreCheckpoint} from './checkpoints.ts';
import {graphicSource,inspectGraphicText,setGraphicText} from './graphic-text.ts';
import {inspectParams,editParams} from './params.ts';
import {LibraryLink} from './library.ts';
import {relinkMedia} from './relink.ts';
import {collectProject} from './collect.ts';
import {libraryCommand,libraryEndpoint} from '../library/client.ts';
import sourceMedia from '../shared/source-media.cjs';
import reviewImage from '../shared/review-image.cjs';
import {insertSource,sourceJobs} from './source.ts';
import {EngineError,assert,fail,revisions,duration,time,cmp,ZERO} from '../shared/project.ts';

const dir=fs.realpathSync(process.argv[2]),internal=path.join(dir,'.afclip');fs.mkdirSync(internal,{recursive:true});const lockPath=path.join(internal,'engine.lock'),endpointPath=path.join(internal,'endpoint.json');
function alive(pid:number){try{process.kill(pid,0);return true;}catch{return false;}}
try{const fd=fs.openSync(lockPath,'wx');fs.writeFileSync(fd,JSON.stringify({pid:process.pid}));fs.closeSync(fd);}catch(e:any){if(e.code!=='EEXIST')throw e;let old:any;try{old=JSON.parse(fs.readFileSync(lockPath,'utf8'));}catch{process.exit(0);}if(alive(old.pid))process.exit(0);fs.rmSync(lockPath,{force:true});const fd=fs.openSync(lockPath,'wx');fs.writeFileSync(fd,JSON.stringify({pid:process.pid}));fs.closeSync(fd);}
process.on('exit',()=>{try{const lock=JSON.parse(fs.readFileSync(lockPath,'utf8'));if(lock.pid===process.pid){fs.rmSync(lockPath,{force:true});fs.rmSync(endpointPath,{force:true});}}catch{}});
const state=new ProjectState(dir),token=randomBytes(32).toString('hex'),subscribers=new Map<http.ServerResponse,number | null>(),jobs=new Map<string,any>();let requests=0,collecting=0,active:any=null,lastActivity=Date.now(),queue=Promise.resolve();const jobsDir=path.join(internal,'jobs');fs.mkdirSync(jobsDir,{recursive:true});for(const entry of fs.readdirSync(jobsDir)){const p=path.join(jobsDir,entry,'status.json');if(fs.existsSync(p)){try{const j=JSON.parse(fs.readFileSync(p,'utf8'));if(['running','cancelling'].includes(j.status)){j.status='failed';j.error={code:'ENGINE_INTERRUPTED',message:'Engine ended before the render completed'};atomicJSON(p,j);}jobs.set(j.id,j);}catch{}}}
const library=new LibraryLink(state);
const generations=new Generations(state,library,(value:any)=>publish('change',value),(fn:any)=>{const work=queue.then(fn);queue=work.then(()=>{},()=>{});return work;});
const sources=sourceMedia({projectDir:dir,inspect:async()=>state.inspect(),libraryEndpoint,
 grantFile:(file:string)=>file,grantLibrary:(url:string)=>url});
// Retry the durable project-owned outbox without making playback/export depend on the catalog.
setTimeout(()=>{const work=queue.then(()=>library.recover());queue=work.then(()=>{},()=>{});},100);
setInterval(()=>{try{lifecycle.assertAvailable();void library.flush();}catch{}},15000).unref();
let openingPreview: Promise<{pid: number}> | undefined;

function eventMessage(event: string, data: any) {
 return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function subscribe(req: http.IncomingMessage, res: http.ServerResponse) {
 const pid = Number(req.headers['x-afclip-preview-pid']);
 subscribers.set(res, Number.isSafeInteger(pid) && pid > 0 ? pid : null);
 res.on('close', () => subscribers.delete(res));
 res.writeHead(200, {'Content-Type':'text/event-stream', 'Cache-Control':'no-cache', 'Connection':'keep-alive'});
 res.write(eventMessage('hello', state.inspect()));
}

function showPreview() {
 for (const [stream, pid] of subscribers) {
  if (pid && !stream.destroyed && !stream.writableEnded) {
   stream.write(eventMessage('preview-refresh', state.inspect()));
   return {pid};
  }
 }
 // Concurrent opens share the launch until the player has subscribed.
 openingPreview ??= openPreview(dir).finally(() => { openingPreview = undefined; });
 return openingPreview;
}

function publish(event:string,data:any){for(const s of subscribers.keys())s.write(eventMessage(event,data));}
function jobChanged(j:any){atomicJSON(path.join(jobsDir,j.id,'status.json'),j);publish('job',j);}
function result(res:http.ServerResponse,value:any,status=200){res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify({ok:true,result:value}));}
function error(res:http.ServerResponse,e:any){res.writeHead(e.code==='CONFLICT'||e.code==='RENDER_LOCKED'?409:400,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:false,error:{code:e.code||'INTERNAL',message:e.message||String(e),details:e.details||{}}}));}
function startRender(command:any){
 state.requireUnlocked();
 const kind=command.kind||'export',review=kind==='review',verification=command.verification??'quick';
 const software=review||(process.platform==='darwin'&&kind==='export');
 const mode=command.mode||(software?'software':'gpu');
 assert(['quick','full'].includes(verification),'Verification must be quick or full');
 assert(['export','frame','review'].includes(kind)&&['gpu','software'].includes(mode),'Unsupported render kind or mode');
 const reviewMode=review?command.reviewMode??'both':undefined;
 if(review){
  assert(command.range,'Review requires a timeline range');
  assert(['both','audio','video'].includes(reviewMode),'Invalid review mode');
  assert(mode==='software','Review uses software rendering');
 }
 const id=`job_${randomUUID().replaceAll('-','')}`;
 const extension=kind==='frame'?'.png':reviewMode==='audio'?'.wav':'.mp4';
 const destination=review&&command.output===undefined?path.join(dir,'cache','reviews',id+extension):command.output;
 assert(typeof destination==='string'&&path.isAbsolute(destination),'Render output must be an absolute path');
 const output=path.resolve(destination);
 assert(path.extname(output).toLowerCase()===extension,`Expected ${extension} output`);
 assert(!state.p.media.some(m=>path.resolve(dir,m.path).toLowerCase()===output.toLowerCase()),'Output must not overwrite source media');
 for(const m of state.p.media.filter(m=>m.kind==='graphic')){
  for(const p of [m.path,m.metadata.authoringPath].filter(Boolean)){
   const assetRoot=path.resolve(dir,p).toLowerCase();
   assert(output.toLowerCase()!==assetRoot&&!output.toLowerCase().startsWith(assetRoot+path.sep),'Output must not overwrite graphic assets');
  }
 }
 assert(!output.toLowerCase().startsWith(internal.toLowerCase()+path.sep),'Output cannot be inside engine state');
 const end=duration(state.p);
 assert(cmp(end,ZERO)>0,'Project has no timeline content');
 if(kind==='frame'){
  time(command.frameTime,'frameTime');
  assert(cmp(command.frameTime,ZERO)>=0&&cmp(command.frameTime,end)<0,'Frame time must be inside the timeline');
 }
 if(command.range){
  const start=time(command.range.start),stop=time(command.range.end);
  assert(cmp(start,ZERO)>=0&&cmp(stop,start)>0&&cmp(stop,end)<=0,'Invalid render range',{timelineEnd:end});
 }
 const hasPicture=reviewMode!=='audio';
 const imageSize=kind==='frame'||(review&&hasPicture)?reviewImage.reviewSize(command.imageSize):undefined;
 const reviewInfo=review?{reviewMode,range:command.range,imageSize,sequenceId:state.p.activeSequenceId,
  frameRate:hasPicture?state.p.fps:undefined}:{};
 const jobDir=path.join(jobsDir,id),cancelFile=path.join(jobDir,'cancel'),configPath=path.join(jobDir,'config.json');
 fs.mkdirSync(jobDir,{recursive:true});
 const j={id,status:'running',kind,mode,verification:hasPicture?verification:undefined,output,...reviewInfo,
  createdAt:new Date().toISOString(),projectRevision:state.p.revision,progress:0};
 jobs.set(id,j);state.locked=id;
 atomicJSON(configPath,{projectDir:dir,project:structuredClone(state.p),output,mode,verification,
  range:command.range,kind,reviewMode,imageSize,frameTime:command.frameTime,jobId:id,cancelFile});
 const log=fs.openSync(path.join(jobDir,'worker.log'),'a');let child:any;try{const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;child=spawn(process.execPath,[fileURLToPath(new URL('../render/job.cjs',import.meta.url)),configPath],{cwd:fileURLToPath(new URL('../../',import.meta.url)),windowsHide:true,stdio:['ignore','pipe',log],env});}catch(e){fs.closeSync(log);state.locked=null;throw e;}fs.closeSync(log);active={job:j,child,cancelFile};jobChanged(j);publish('change',state.inspect());let buffer='',terminal:any=null;const finish=(event:any)=>{if(!['running','cancelling'].includes(j.status))return;Object.assign(j,event,{status:event.type==='complete'?'completed':event.type==='cancelled'?'cancelled':'failed',finishedAt:new Date().toISOString()});delete(j as any).type;if(j.status==='completed')Object.assign(j,{progress:1,phase:'completed'});if(active?.job.id===id)active=null;if(state.locked===id)state.locked=null;jobChanged(j);publish('change',state.inspect());lastActivity=Date.now();};child.stdout.on('data',(b:Buffer)=>{buffer+=b.toString();if(buffer.length>2_000_000){child.kill();return;}let index;while((index=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,index);buffer=buffer.slice(index+1);try{const e=JSON.parse(line);if(e.type==='progress'){Object.assign(j,{...e});delete(j as any).type;publish('job',j);}else if(['complete','cancelled','error'].includes(e.type))terminal=e;}catch{}}});child.on('error',(e:any)=>finish({type:'error',error:{code:'WORKER_START',message:e.message}}));child.on('close',(code:number,signal:string)=>finish(terminal||{type:'error',error:{code:'WORKER_EXIT',message:`Render worker exited without completion (${code??signal})`,log:path.join(jobDir,'worker.log')}}));return j;
}
async function command(c:any){lifecycle.assertAvailable();assert(c&&typeof c.command==='string','Missing command');if(c.command.startsWith('generation-'))return generations.command(c);switch(c.command){
 case 'preview':return showPreview();
 case 'inspect':return inspectProject(state,c);
 case 'text-fields':return inspectGraphicText(state,c.clipId);
 case 'graphic-source':return graphicSource(state,c.id);
 case 'text-set':{const r=setGraphicText(state,c);publish('change',r);return r;}
 case 'params':return inspectParams(state,c);
 case 'param-edit':{const r=editParams(state,c);publish('change',r);return r;}
 case 'source-inspect':return sources.preview(c.id);
 case 'source-frames':{const media=state.p.media.find(m=>m.id===c.id),link=media?.metadata?.library;assert(link,'Source must be registered in the library');const asset=await libraryCommand({command:'inspect',id:link.assetId,sourceId:link.sourceId});assert(asset.libraryId===link.libraryId&&asset.sourceMatches&&!asset.deleted&&!asset.purged,'Library source changed or was removed');return libraryCommand({command:'frames',id:link.assetId});}
 case 'source-waveform':return sources.waveform(c.id,c);
 case 'source-prepare':case 'source-jobs':case 'source-cancel':return sourceJobs(state,c);
 case 'source-insert':{const r=await insertSource(state,c);publish('change',r);return r;}
 case 'library-status':return library.status();
 case 'library-sync':{const result=await library.migrate();await library.flush();publish('change',state.inspect());return {...result,...library.status()};}
 case 'apply':{const r=state.batch(c.batch);generations.reconcile();await library.sync();publish('change',r);return r;}
 case 'undo':case 'redo':{const r=state.history(c.command);generations.reconcile();await library.sync();publish('change',r);return r;}
 case 'collect':{collecting++;try{return await collectProject(state,c);}finally{collecting--;}};
 case 'checkpoint':return checkpoint(state,c.task);
 case 'checkpoints':return listCheckpoints(state);
 case 'restore':{const r=restoreCheckpoint(state,c.checkpointId||'latest',c.confirmation);await library.sync();publish('change',r);return r;}
 case 'asset-builtin':case 'asset-duplicate':{state.requireUnlocked();
  const old=state.p.media.find(m=>m.id===c.assetId);
  const m=c.command==='asset-builtin'?importBuiltin(dir,c.name):importGraphic(dir,path.resolve(dir,(old||fail('NOT_FOUND','Asset not found')).path));
  const pre=revisions(state.p);pre[`media:${m.id}`]=0;
  const r=state.batch({preconditions:pre,operations:[{op:'put',collection:'media',value:m}]});publish('change',r);return {media:r.project.media.find(x=>x.id===m.id),...r};}
 case 'relink':{const r=await relinkMedia(state,library,c);publish('change',r);return r;}
 case 'import':{state.requireUnlocked();assert(typeof c.path==='string','Import requires path');let m=c.kind==='graphic'?importGraphic(dir,c.path):await inspectMedia(c.path,c.kind);try{m=await library.register(m);const pre=revisions(state.p);pre[`media:${m.id}`]=0;const r=state.batch({preconditions:pre,operations:[{op:'put',collection:'media',value:m}]});await library.sync();publish('change',r);return {media:r.project.media.find(x=>x.id===m.id),...r};}catch(e){await library.sync();throw e;}}
 case 'library-import':{state.requireUnlocked();const item=await libraryCommand(c.selection?{command:'selection',id:c.id,revision:c.selection.revision,sourceId:c.selection.sourceId,startFrame:c.selection.startFrame,endFrame:c.selection.endFrame,startSample:c.selection.startSample,endSample:c.selection.endSample}:{command:'inspect',id:c.id}),a=item.parent||item;assert(!c.libraryId||c.libraryId===a.libraryId,'Drop belongs to another library');assert(!c.sourceId||c.sourceId===item.sourceId,'Dropped source version changed; select it again');assert(a.availability==='available'&&!a.deleted,'Library source is unavailable');let m=await inspectMedia(a.path);m={...m,metadata:{...m.metadata,library:{libraryId:a.libraryId,assetId:a.id,sourceId:item.parent?item.sourceId:a.sourceId,sourceLocations:a.source.locations,rangeId:item.parent?item.id:undefined,rangeRevision:item.parent?item.revision:undefined,start:item.start,end:item.end,boundaries:item.boundaries,temporary:!!item.temporary,name:item.name}}};const pre=revisions(state.p);pre[`media:${m.id}`]=0;const r=state.batch({preconditions:pre,operations:[{op:'put',collection:'media',value:m}]});await library.sync();publish('change',r);return {media:r.project.media.find(x=>x.id===m.id),...r};}
 case 'render':return startRender(c);
 case 'status':return c.jobId?(jobs.get(c.jobId)||fail('NOT_FOUND','Unknown render job',{jobId:c.jobId})):{active:active?.job||null,jobs:[...jobs.values()].slice(-30)};
 case 'cancel':{if(!active)fail('NOT_RENDERING','No render is running');assert(!c.jobId||c.jobId===active.job.id,'Requested job is not active');fs.writeFileSync(active.cancelFile,'cancel\n');active.job.status='cancelling';jobChanged(active.job);return active.job;}
 case 'close':state.requireUnlocked();for(const controller of generations.active.values())controller.abort();assert(!collecting,'Wait for project collection to finish before closing the engine');setTimeout(()=>{for(const s of subscribers.keys())s.end();server.close(()=>process.exit(0));},30);return {closed:true};
 default:fail('UNKNOWN_COMMAND',`Unknown command: ${c.command}`);
}}
const server=http.createServer(async(req,res)=>{lastActivity=Date.now();const origin=req.headers.origin;if(origin&&origin!=='null'){error(res,new EngineError('ORIGIN_DENIED','Browser origins cannot access the local engine'));return;}if(req.headers.authorization!==`Bearer ${token}`){res.writeHead(401);res.end(JSON.stringify({ok:false,error:{code:'UNAUTHORIZED',message:'Engine token required',details:{}}}));return;}try{if(req.method==='GET'&&req.url==='/v1/health'){result(res,{version:1,pid:process.pid,release:runtimeInfo.identity});return;}if(req.method==='GET'&&req.url==='/v1/inspect'){result(res,state.inspect());return;}if(req.method==='GET'&&req.url==='/v1/events'){subscribe(req,res);return;}if(req.method!=='POST'||req.url!=='/v1/command')fail('NOT_FOUND','Unknown API route');let body='';for await(const chunk of req){body+=chunk;assert(body.length<=4_000_000,'Request exceeds 4 MB');}lifecycle.assertAvailable();requests++;res.once('finish',()=>requests--);const c=JSON.parse(body);if(['preview','collect','source-inspect','source-waveform','source-prepare','source-jobs','source-cancel','library-status','status','generation-status','generation-voices'].includes(c.command)){result(res,await command(c));return;}const work=queue.then(async()=>{const before=c.response==='changes'?structuredClone(state.inspect()):undefined;const after=await command(c);return before?projectChanges(before,after):after;});queue=work.then(()=>{},()=>{});result(res,await work);}catch(e){error(res,e);}});
serviceReady=true;
server.listen(0,'127.0.0.1',()=>{const address=server.address()as any;atomicJSON(endpointPath,{url:`http://127.0.0.1:${address.port}/v1`,token,pid:process.pid,projectDir:dir});console.log(`Project engine ${state.p.id} listening on ${address.port}`);});
setInterval(()=>{for(const s of subscribers.keys())s.write(': keepalive\n\n');if(!active&&!generations.active.size&&!collecting&&!subscribers.size&&Date.now()-lastActivity>5*60_000)server.close(()=>process.exit(0));},15000).unref();
// Only accepted immutable graphic snapshots reach workers. Two unchanged observations
// debounce multi-file saves, and the render lock postpones acceptance until completion.
const pendingGraphics=new Map<string,string>();
setInterval(()=>{const work=queue.then(()=>{lifecycle.assertAvailable();generations.reconcile();for(const m of state.p.media.filter(m=>m.kind==='graphic'&&m.metadata.authoringPath)){try{const source=path.resolve(dir,m.metadata.authoringPath);assert(source.startsWith(path.resolve(dir,'graphics')+path.sep),'Graphic authoring directory escaped project');const signature=graphicSignature(source);if(signature===m.metadata.assetSignature){pendingGraphics.delete(m.id);continue;}if(pendingGraphics.get(m.id)!==signature){pendingGraphics.set(m.id,signature);continue;}if(state.locked)continue;const snapshot=snapshotGraphic(dir,m.id,source),pre=revisions(state.p);pre[`usage:${m.id}`]??=0;const result=state.batch({preconditions:pre,operations:[{op:'put',collection:'media',value:{id:m.id,path:snapshot.path,metadata:{...m.metadata,assetSignature:snapshot.signature,...reloadAssetMetadata(source,m.metadata)}}}]});pendingGraphics.delete(m.id);publish('change',result);}catch(e:any){if(e.code!=='TRACK_LOCKED')publish('graphic-error',{mediaId:m.id,error:{code:e.code||'GRAPHIC_RELOAD',message:e.message}});}}});queue=work.then(()=>{},()=>{});},1000).unref();
