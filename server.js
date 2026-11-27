const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto'),{spawn,spawnSync}=require('child_process'),url=require('url'),os=require('os');
const ROOT=__dirname,DATA=path.join(ROOT,'data'),USERS=path.join(DATA,'users.json'),SESS=path.join(DATA,'sessions.json'),SERVERS=path.join(DATA,'servers');
for(const d of [DATA,SERVERS])fs.mkdirSync(d,{recursive:true});
for(const [f,i] of [[USERS,[]],[SESS,{}]])if(!fs.existsSync(f))fs.writeFileSync(f,JSON.stringify(i,null,2));
const running=new Map(),logs=new Map(),state=new Map(),restartPending=new Set(),manualStop=new Set(),restartTimers=new Map();
const IDLE_MS=24*60*60*1000;
function rj(f,d){try{return JSON.parse(fs.readFileSync(f,'utf8'))}catch{return d}} function wj(f,d){fs.writeFileSync(f,JSON.stringify(d,null,2))}
function id(){return crypto.randomBytes(5).toString('hex')} function hash(p,s=crypto.randomBytes(16).toString('hex')){return{salt:s,hash:crypto.scryptSync(p,s,64).toString('hex')}} function verify(p,o){try{return crypto.timingSafeEqual(Buffer.from(hash(p,o.salt).hash,'hex'),Buffer.from(o.hash,'hex'))}catch{return false}}
function cookie(req,n){const m=(req.headers.cookie||'').match(new RegExp('(?:^|; )'+n+'=([^;]+)'));return m?decodeURIComponent(m[1]):null}
function auth(req){const t=cookie(req,'atlas_session');if(!t)return null;const ss=rj(SESS,{}),uid=ss[t];return rj(USERS,[]).find(u=>u.id===uid)||null}
function send(res,status,data,type='application/json'){res.writeHead(status,{'Content-Type':type,'Cache-Control':'no-store','Access-Control-Allow-Origin':'same-origin'});res.end(type==='application/json'?JSON.stringify(data):data)}
function body(req,max=2e6){return new Promise((resolve,reject)=>{let b='';req.on('data',c=>{b+=c;if(b.length>max){reject(Error('Request too large'));req.destroy()}});req.on('end',()=>{try{resolve(b?JSON.parse(b):{})}catch{reject(Error('Invalid JSON'))}});req.on('error',reject)})}
function serverDir(sid){return path.join(SERVERS,sid)} function meta(sid){return rj(path.join(serverDir(sid),'meta.json'),null)}
function owned(u,sid){const m=meta(sid);return m&&(m.ownerId===u.id||((m.access||[]).some(a=>a.username.toLowerCase()===u.username.toLowerCase())))?m:null}
function isOwner(u,m){return m&&m.ownerId===u.id} function canControl(u,m){return isOwner(u,m)||(m.access||[]).some(a=>a.username.toLowerCase()===u.username.toLowerCase()&&a.role==='control')}
function safePath(sid,p=''){const base=path.resolve(serverDir(sid)),target=path.resolve(base,String(p||''));if(target!==base&&!target.startsWith(base+path.sep))throw Error('Invalid path');let probe=target;while(!fs.existsSync(probe)&&probe!==base)probe=path.dirname(probe);const realBase=fs.realpathSync(base),realProbe=fs.realpathSync(probe);if(realProbe!==realBase&&!realProbe.startsWith(realBase+path.sep))throw Error('Invalid path: symbolic link escapes the server folder.');if(fs.existsSync(target)){const realTarget=fs.realpathSync(target);if(realTarget!==realBase&&!realTarget.startsWith(realBase+path.sep))throw Error('Invalid path: symbolic link escapes the server folder.');}return target}
function st(sid){const p=running.get(sid),s=state.get(sid)||{};return{status:p?(restartPending.has(sid)?'restarting':s.starting?'starting':'online'):'offline',pid:p?p.pid:null,players:s.players||0,startedAt:s.startedAt||null,estimatedStartSeconds:s.estimatedStartSeconds||25}}
function log(sid,line){let a=logs.get(sid)||[];a.push(String(line));if(a.length>800)a=a.slice(-800);logs.set(sid,a);parsePlayers(sid,String(line))}
function parsePlayers(sid,line){let s=state.get(sid)||{players:0,playerNames:[],starting:true};const before=s.players;let m=line.match(/There are (\d+) of a max of/i);if(m)s.players=Number(m[1]);let j=line.match(/: (\S+) joined the game$/);if(j&&!s.playerNames.includes(j[1]))s.playerNames.push(j[1]);let l=line.match(/: (\S+) left the game$/);if(l)s.playerNames=s.playerNames.filter(x=>x!==l[1]);if(!s.players)s.players=s.playerNames.length;if(s.players>0){s.idleSince=null}else if(before>0&&s.players===0){s.idleSince=Date.now()}state.set(sid,s);scheduleIdle(sid)}
function scheduleIdle(sid){const s=state.get(sid)||{};if(s.idleTimer)clearTimeout(s.idleTimer);if(!running.has(sid)||s.players>0)return;s.idleSince=s.idleSince||Date.now();s.idleTimer=setTimeout(()=>{if(running.has(sid)&&(state.get(sid)?.players||0)===0){log(sid,'[AtlasHost] 0 players for 24 hours. Stopping automatically.');stop(sid)}},Math.max(0,IDLE_MS-(Date.now()-s.idleSince)));state.set(sid,s)}

async function ensureServerJar(sid){
  const dir=serverDir(sid), m=meta(sid), jar=path.join(dir,'server.jar');
  if(fs.existsSync(jar)) return {downloaded:false,file:'server.jar'};
  const version=encodeURIComponent(m.minecraftVersion||'26.3');
  const software=String(m.software||'Vanilla').toLowerCase();
  if(software==='vanilla'){
    const mr=await fetch('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json',{headers:{'User-Agent':'AtlasHost/0.4.2 (https://atlashost.example)'}});
    if(!mr.ok) throw Error('Minecraft version catalog is unavailable.');
    const manifest=await mr.json();
    const v=(manifest.versions||[]).find(x=>x.id===m.minecraftVersion);
    if(!v) throw Error('Minecraft version '+m.minecraftVersion+' was not found in the official version manifest.');
    const vr=await fetch(v.url,{headers:{'User-Agent':'AtlasHost/0.4.2 (https://atlashost.example)'}});
    if(!vr.ok) throw Error('Minecraft version metadata could not be downloaded.');
    const meta=await vr.json();
    const url=meta?.downloads?.server?.url;
    if(!url) throw Error('This Minecraft version does not publish a server JAR in the official manifest.');
    const r=await fetch(url,{headers:{'User-Agent':'AtlasHost/0.4.2 (https://atlashost.example)'}});
    if(!r.ok) throw Error('Minecraft server JAR download failed ('+r.status+').');
    const tmp=jar+'.download';
    fs.writeFileSync(tmp,Buffer.from(await r.arrayBuffer()));
    fs.renameSync(tmp,jar);
    return {downloaded:true,file:'server.jar'};
  }
  if(software==='paper'){
    const ua='AtlasHost/0.4.2 (https://atlashost.example)';
    const api='https://fill.papermc.io/v3/projects/paper/versions/'+version+'/builds';
    const vr=await fetch(api,{headers:{'User-Agent':ua,'Accept':'application/json'}});
    if(!vr.ok) throw Error('Paper download service returned HTTP '+vr.status+'.');
    const builds=await vr.json();
    const stable=(Array.isArray(builds)?builds:[]).find(b=>String(b.channel||'').toUpperCase()==='STABLE' && b.downloads && b.downloads['server:default']);
    if(!stable) throw Error('No stable Paper build is available for Minecraft '+m.minecraftVersion+'.');
    const u=stable.downloads['server:default'].url;
    if(!u) throw Error('Paper did not provide a server download URL.');
    const r=await fetch(u,{headers:{'User-Agent':ua}});
    if(!r.ok) throw Error('Paper JAR download failed (HTTP '+r.status+').');
    const tmp=jar+'.download';
    fs.writeFileSync(tmp,Buffer.from(await r.arrayBuffer()));
    fs.renameSync(tmp,jar);
    return {downloaded:true,file:'server.jar',build:stable.id||stable.number||null};
  }
  throw Error('Automatic JAR provisioning is not yet available for '+m.software+'. Use a supported distribution or upload a compatible JAR.');
}
async function backupServer(sid,reason='manual'){
  const source=serverDir(sid), bdir=path.join(source,'backups');
  fs.mkdirSync(bdir,{recursive:true});
  const stamp=new Date().toISOString().replace(/[:.]/g,'-');
  const out=path.join(bdir,reason+'-'+stamp+'.zip');
  const stage=path.join(DATA,'.backup-stage-'+sid+'-'+Date.now());
  fs.mkdirSync(stage,{recursive:true});
  try{
    fs.cpSync(source,stage,{recursive:true,filter:(src)=>{
      const rel=path.relative(source,src);
      return rel!=='' && !rel.startsWith('backups'+path.sep) && rel!=='backups' && !rel.startsWith('.backup-stage') && !rel.endsWith('.download');
    }});
    await zipDir(stage,out);
    return out;
  }finally{try{fs.rmSync(stage,{recursive:true,force:true})}catch{}}
}
async function maintenance(){
  const now=Date.now();
  for(const sid of fs.readdirSync(SERVERS)){
    const m=meta(sid);if(!m)continue;
    const last=m.lastOfflineAt?Date.parse(m.lastOfflineAt):Date.parse(m.createdAt||'');
    if(last && now-last>31*24*60*60*1000 && !running.has(sid)){
      try{fs.rmSync(serverDir(sid),{recursive:true,force:true});}catch{}
    }
  }
}
async function midnightBackups(){
  for(const sid of fs.readdirSync(SERVERS)){
    const m=meta(sid);if(!m||running.has(sid))continue;
    try{const p=running.get(sid);if(p){try{p.stdin.write('save-all flush\n')}catch{}await new Promise(r=>setTimeout(r,1500));}await backupServer(sid,'auto-midnight');}catch(e){console.error('[AtlasHost] Automatic backup failed for',sid,e.message)}
  }
}
function scheduleMaintenance(){
  const now=new Date(), next=new Date(now);
  next.setHours(24,0,0,0);
  setTimeout(async()=>{await midnightBackups();await maintenance();scheduleMaintenance()},next-now);
  setTimeout(maintenance,60*60*1000);
}
async function start(sid){if(running.has(sid))return;manualStop.delete(sid);const oldTimer=restartTimers.get(sid);if(oldTimer){clearTimeout(oldTimer);restartTimers.delete(sid)}const dir=serverDir(sid),m=meta(sid);if(!fs.existsSync(path.join(dir,'eula.txt'))||!/eula=true/i.test(fs.readFileSync(path.join(dir,'eula.txt'),'utf8')))throw Error('Minecraft EULA has not been accepted.');await ensureServerJar(sid);
 writeProps(sid,'pause-when-empty-seconds','86400');
 const t=Date.now();const p=spawn('java',['-Xms512M','-Xmx'+(m.ramMb||2048)+'M','-jar','server.jar','nogui'],{cwd:dir,stdio:['pipe','pipe','pipe'],windowsHide:true});running.set(sid,p);state.set(sid,{starting:true,players:0,playerNames:[],startedAt:new Date().toISOString(),startedMs:t,estimatedStartSeconds:25,idleSince:Date.now()});log(sid,'[AtlasHost] Starting Minecraft... Estimated startup: about 25 seconds.');
 const out=d=>d.toString().split(/\r?\n/).filter(Boolean).forEach(x=>{if(/Done \(/.test(x)){const mm=meta(sid);if(mm){mm.lastOnlineAt=new Date().toISOString();wj(path.join(serverDir(sid),'meta.json'),mm)}const s=state.get(sid)||{};s.starting=false;s.estimatedStartSeconds=Math.max(1,Math.round((Date.now()-t)/1000));state.set(sid,s);log(sid,'[AtlasHost] Server is ready.');}log(sid,x)});p.stdout.on('data',out);p.stderr.on('data',out);p.on('error',e=>{log(sid,'[AtlasHost] Java could not be started: '+e.message);running.delete(sid);restartPending.delete(sid)});p.on('close',c=>{log(sid,'[AtlasHost] Process exited with code '+c);running.delete(sid);const s=state.get(sid)||{};if(s.idleTimer)clearTimeout(s.idleTimer);const mm=meta(sid);if(mm){mm.lastOfflineAt=new Date().toISOString();wj(path.join(serverDir(sid),'meta.json'),mm)}state.set(sid,{...s,starting:false});if(restartPending.has(sid)&&!manualStop.has(sid)){const timer=setTimeout(()=>{restartTimers.delete(sid);if(restartPending.has(sid)&&!manualStop.has(sid)){restartPending.delete(sid);start(sid).catch(e=>log(sid,'[AtlasHost] Restart failed: '+e.message));}},1200);restartTimers.set(sid,timer);}});scheduleIdle(sid)}
function stop(sid,options={}){
 if(options.forRestart)manualStop.delete(sid);else{manualStop.add(sid);restartPending.delete(sid);}
 const pending=restartTimers.get(sid);if(pending){clearTimeout(pending);restartTimers.delete(sid)}
 const p=running.get(sid);if(!p)return false;
 log(sid,options.forRestart?'[AtlasHost] Restart requested. Saving and stopping safely...':'[AtlasHost] Stop requested. Saving and stopping safely...');
 try{if(p.stdin && !p.stdin.destroyed)p.stdin.write('save-all flush\nstop\n')}catch{}
 const killTimer=setTimeout(()=>{
   if(running.get(sid)===p){
     log(sid,'[AtlasHost] Graceful shutdown timed out; terminating server process.');
     try{if(process.platform==='win32'&&p.pid)spawn('taskkill',['/pid',String(p.pid),'/t','/f'],{windowsHide:true});else p.kill('SIGTERM')}catch{}
   }
 },30000);
 p.once('close',()=>clearTimeout(killTimer));
 return true;
}
function restart(sid){manualStop.delete(sid);if(!running.has(sid)){return start(sid)}restartPending.add(sid);log(sid,'[AtlasHost] Restart queued. The server will start again after shutdown.');stop(sid,{forRestart:true});return Promise.resolve()}
function allServers(u){return fs.readdirSync(SERVERS).filter(s=>meta(s)).map(s=>{const m=meta(s),addrs=getAddresses();return {...m,...st(s),hasJar:fs.existsSync(path.join(serverDir(s),'server.jar')),joinAddress:(addrs[0]||'127.0.0.1')+':'+m.port}}).filter(m=>m.ownerId===u.id||(m.access||[]).some(a=>a.username.toLowerCase()===u.username.toLowerCase()))}
function allocatePort(){const used=new Set(fs.readdirSync(SERVERS).map(s=>meta(s)?.port).filter(Boolean));for(let p=25565;p<45565;p++)if(!used.has(p))return p;throw Error('No free local Minecraft ports are available.')}
function writeProps(sid,key,val){const f=path.join(serverDir(sid),'server.properties');let lines=fs.existsSync(f)?fs.readFileSync(f,'utf8').split(/\r?\n/):[];let found=false;lines=lines.map(x=>{if(new RegExp('^\\s*'+key.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'\\s*=','i').test(x)){found=true;return key+'='+val}return x});if(!found)lines.push(key+'='+val);fs.writeFileSync(f,lines.join('\n'))}
function zipDir(src,out){return new Promise((resolve,reject)=>{const ps=process.platform==='win32'?spawn('tar',['-a','-c','-f',out,'-C',src,'.'],{windowsHide:true}):spawn('zip',['-r',out,'.'],{cwd:src});ps.on('close',c=>c===0?resolve():reject(Error('Archive failed. Ensure the ZIP utility is installed and there is enough disk space.')));ps.on('error',reject)})}
function unzipFile(zip,dest){return new Promise((resolve,reject)=>{const ps=process.platform==='win32'?spawn('tar',['-xf',zip,'-C',dest],{windowsHide:true}):spawn('unzip',['-o',zip,'-d',dest]);ps.on('close',c=>c===0?resolve():reject(Error('Archive extraction failed. Ensure the ZIP utility is installed and there is enough disk space.')));ps.on('error',reject)})}
function zipEntryNames(zip){const r=process.platform==='win32'?spawnSync('tar',['-tf',zip],{encoding:'utf8',windowsHide:true,maxBuffer:100*1024*1024}):spawnSync('unzip',['-Z1',zip],{encoding:'utf8',maxBuffer:100*1024*1024});if(r.error||r.status!==0)throw Error('Invalid ZIP archive or ZIP utility unavailable.');const names=(r.stdout||'').split(/\r?\n/).filter(Boolean);if(!names.length)throw Error('The ZIP archive is empty.');for(const n of names){const normalized=n.replace(/\\/g,'/');if(normalized.startsWith('/')||/^[A-Za-z]:/.test(normalized)||normalized.split('/').some(x=>x==='..'))throw Error('ZIP contains an unsafe path.');}return names;}
async function restoreBackupZip(sid,zip){const dir=serverDir(sid),tmp=path.join(DATA,'.restore-'+sid+'-'+Date.now()),extract=path.join(tmp,'extract');fs.mkdirSync(extract,{recursive:true});try{const names=zipEntryNames(zip);if(names.length>100000)throw Error('ZIP contains too many entries.');await unzipFile(zip,extract);const checkTree=d=>{for(const ent of fs.readdirSync(d,{withFileTypes:true})){const full=path.join(d,ent.name),st=fs.lstatSync(full);if(st.isSymbolicLink())throw Error('ZIP contains a symbolic link, which is not allowed.');if(st.isDirectory())checkTree(full);}};checkTree(extract);let source=extract;const entries=fs.readdirSync(extract);if(entries.length===1&&fs.statSync(path.join(extract,entries[0])).isDirectory())source=path.join(extract,entries[0]);if(!fs.existsSync(path.join(source,'server.properties'))&&!fs.existsSync(path.join(source,'server.jar')))throw Error('This ZIP does not look like a full Minecraft server backup.');await backupServer(sid,'before-restore');const rollback=path.join(tmp,'rollback');fs.mkdirSync(rollback);for(const name of fs.readdirSync(dir)){if(name==='meta.json'||name==='backups'||name.startsWith('.'))continue;fs.renameSync(path.join(dir,name),path.join(rollback,name));}try{for(const name of fs.readdirSync(source)){if(name==='meta.json'||name==='backups'||name.startsWith('.restore-'))continue;fs.cpSync(path.join(source,name),path.join(dir,name),{recursive:true});}}catch(e){for(const name of fs.readdirSync(dir)){if(name!=='meta.json'&&name!=='backups'&&!name.startsWith('.'))fs.rmSync(path.join(dir,name),{recursive:true,force:true});}for(const name of fs.readdirSync(rollback))fs.renameSync(path.join(rollback,name),path.join(dir,name));throw e;}return true;}finally{fs.rmSync(tmp,{recursive:true,force:true});}}
const MODRINTH_UA='AtlasHost/0.5.8 (https://atlashost.local)';
async function modrinthFetch(endpoint){let r;try{r=await fetch('https://api.modrinth.com/v2'+endpoint,{headers:{'User-Agent':MODRINTH_UA,'Accept':'application/json'},signal:AbortSignal.timeout(20000)});}catch(e){throw Error('Could not reach Modrinth. Check the host internet connection and try again. ('+e.message+')')}if(!r.ok){let detail='';try{detail=(await r.text()).slice(0,180)}catch{}throw Error('Modrinth returned HTTP '+r.status+(detail?': '+detail:''));}return r;}
async function pluginSearch(q,version){
  const facets=[['project_type:plugin']];if(version)facets.push(['versions:'+version]);
  const params=new URLSearchParams({query:String(q||''),limit:'24',facets:JSON.stringify(facets),index:'relevance'});
  const d=await (await modrinthFetch('/search?'+params.toString())).json();
  return(d.hits||[]).map(x=>({id:x.project_id,title:x.title,description:x.description,downloads:Number(x.downloads)||0,icon:x.icon_url,slug:x.slug}));
}
async function pluginInstall(sid,project,version){
  if(!/^[a-zA-Z0-9_-]{3,64}$/.test(String(project||'')))throw Error('Invalid Modrinth project ID.');
  const m=meta(sid);if(!m||!['paper','purpur'].includes(String(m.software||'').toLowerCase()))throw Error('Plugins can only be installed on Paper-compatible servers. Change this server software to Paper first.');
  const params=new URLSearchParams({loaders:JSON.stringify(['paper']),game_versions:JSON.stringify([String(version||m.minecraftVersion||'26.3')])});
  const vs=await (await modrinthFetch('/project/'+encodeURIComponent(project)+'/version?'+params.toString())).json();
  const pick=Array.isArray(vs)?vs.find(x=>(x.game_versions||[]).includes(String(version||m.minecraftVersion||'26.3'))):null;
  if(!pick)throw Error('No Paper plugin release is marked compatible with Minecraft '+(version||m.minecraftVersion)+'. Try another plugin version or Minecraft version.');
  const f=(pick.files||[]).find(x=>x.primary)||pick.files?.[0];if(!f||!f.url)throw Error('Modrinth did not provide a downloadable plugin file.');
  const fileName=path.basename(String(f.filename||'plugin.jar'));if(!fileName.toLowerCase().endsWith('.jar'))throw Error('The selected Modrinth file is not a .jar plugin.');
  let download;try{download=await fetch(f.url,{headers:{'User-Agent':MODRINTH_UA},signal:AbortSignal.timeout(60000)});}catch(e){throw Error('Plugin download failed: '+e.message)}
  if(!download.ok)throw Error('Plugin download returned HTTP '+download.status+'.');
  const data=Buffer.from(await download.arrayBuffer());if(data.length<4||data.length>100*1024*1024)throw Error('Plugin download is empty or exceeds the 100 MB limit.');
  const dir=path.join(serverDir(sid),'plugins');fs.mkdirSync(dir,{recursive:true});const target=path.join(dir,fileName);const tmp=target+'.download';fs.writeFileSync(tmp,data);fs.renameSync(tmp,target);
  return{filename:fileName,version:pick.version,gameVersions:pick.game_versions,size:data.length};
}
async function getPublicIP(){try{const r=await fetch('https://api.ipify.org?format=json',{headers:{'User-Agent':'AtlasHost/0.3'}});if(r.ok){const d=await r.json();if(d.ip)return d.ip}}catch{}return null}
const server=http.createServer(async(req,res)=>{try{const u=url.parse(req.url,true),p=u.pathname;if(req.method==='GET'&&p==='/api/me'){const x=auth(req);return send(res,200,{user:x?{id:x.id,username:x.username,email:x.email}:null})}
 if(req.method==='POST'&&p==='/api/register'){const b=await body(req);if(!/^[a-zA-Z0-9_]{3,20}$/.test(b.username)||!String(b.email).includes('@')||String(b.password).length<8)return send(res,400,{error:'Use a valid username, email and password (8+ characters).'});let us=rj(USERS,[]);if(us.some(x=>x.username.toLowerCase()===b.username.toLowerCase()||x.email.toLowerCase()===b.email.toLowerCase()))return send(res,409,{error:'Username or email already exists.'});const h=hash(b.password),x={id:id(),username:b.username,email:b.email,passwordHash:h.hash,salt:h.salt,createdAt:new Date().toISOString()};us.push(x);wj(USERS,us);return login(res,x)}
 if(req.method==='POST'&&p==='/api/login'){const b=await body(req),x=rj(USERS,[]).find(x=>x.username.toLowerCase()===String(b.username||'').toLowerCase()||x.email.toLowerCase()===String(b.username||'').toLowerCase());if(!x||!verify(String(b.password||''),{salt:x.salt,hash:x.passwordHash}))return send(res,401,{error:'Invalid login.'});return login(res,x)}
 if(req.method==='POST'&&p==='/api/logout'){const t=cookie(req,'atlas_session'),ss=rj(SESS,{});if(t)delete ss[t];wj(SESS,ss);res.setHeader('Set-Cookie','atlas_session=; Max-Age=0; Path=/');return send(res,200,{ok:true})}
 const user=auth(req);if(p.startsWith('/api/')&&!user)return send(res,401,{error:'Login required.'});
 if(req.method==='GET'&&p==='/api/public-ip')return send(res,200,{ip:await getPublicIP()});
 if(req.method==='GET'&&p==='/api/servers')return send(res,200,{servers:allServers(user)});
 if(req.method==='POST'&&p==='/api/servers'){const b=await body(req);if(!/^[\w -]{1,32}$/.test(b.name||''))return send(res,400,{error:'Invalid server name.'});const ownedN=allServers(user).filter(x=>x.ownerId===user.id).length;if(ownedN>=5)return send(res,400,{error:'You can create up to 5 servers per account.'});const sid=id(),dir=serverDir(sid);fs.mkdirSync(dir,{recursive:true});const m={id:sid,ownerId:user.id,name:b.name,software:b.software||'Vanilla',minecraftVersion:b.version||'26.3',ramMb:Math.min(Math.max(Number(b.ramMb)||8192,512),8192),port:allocatePort(),access:[],createdAt:new Date().toISOString(),hostname:(b.name||'server').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,24)||'server'};wj(path.join(dir,'meta.json'),m);fs.writeFileSync(path.join(dir,'eula.txt'),'eula=false\n');fs.writeFileSync(path.join(dir,'server.properties'),`motd=${m.name}\nmax-players=20\ndifficulty=normal\ngamemode=survival\nonline-mode=true\nwhite-list=false\nserver-port=${m.port}\npause-when-empty-seconds=86400\n`);return send(res,201,{server:{...m,...st(sid),hasJar:false}})}
 const sm=p.match(/^\/api\/servers\/([^/]+)(?:\/(.*))?$/);if(sm){const sid=sm[1],a=sm[2]||'',m=owned(user,sid);if(!m)return send(res,404,{error:'Server not found.'});
  if(req.method==='GET'&&a==='info'){const addrs=getAddresses(); const joinAddress=(addrs[0]||'127.0.0.1')+':'+m.port; return send(res,200,{server:{...m,...st(sid),hasJar:fs.existsSync(path.join(serverDir(sid),'server.jar')),hostname:m.hostname+'.atlashost.fun',joinAddress,localAddresses:addrs,idleStopHours:24},logs:logs.get(sid)||[]})}
  if(req.method==='POST'&&a==='playit-address'){
    if(!isOwner(user,m))return send(res,403,{error:'Owner only.'});
    const b=await body(req),address=String(b.address||'').trim();
    if(address.length>253||! /^(?=.{1,253}$)[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?(?::[0-9]{1,5})?$/.test(address))return send(res,400,{error:'Enter a valid Playit hostname (with an optional port).'});
    m.playitAddress=address;wj(path.join(serverDir(sid),'meta.json'),m);
    return send(res,200,{ok:true,address});
  }
  if(req.method==='POST'&&a==='provision'){
    if(!isOwner(user,m))return send(res,403,{error:'Owner only.'});
    if(running.has(sid))return send(res,400,{error:'Stop the server before installing or replacing server.jar.'});
    try{
      const result=await ensureServerJar(sid);
      return send(res,200,{ok:true,...result});
    }catch(e){
      return send(res,400,{error:e.message||'Server JAR installation failed.'});
    }
  }
  if(req.method==='POST'&&a==='start'){if(!canControl(user,m))return send(res,403,{error:'You only have view access.'});try{await start(sid);return send(res,200,{ok:true,status:st(sid).status})}catch(e){if(/EULA has not been accepted/i.test(e.message))return send(res,409,{error:e.message,eulaRequired:true});return send(res,400,{error:e.message})}}
  if(req.method==='POST'&&a==='stop'){if(!canControl(user,m))return send(res,403,{error:'You only have view access.'});const wasRunning=stop(sid);return send(res,200,{ok:true,wasRunning,status:st(sid).status})}
  if(req.method==='POST'&&a==='restart'){if(!canControl(user,m))return send(res,403,{error:'You only have view access.'});try{await restart(sid);return send(res,200,{ok:true,status:st(sid).status})}catch(e){return send(res,400,{error:e.message||'Restart failed.'})}}
  if(req.method==='POST'&&a==='command'){if(!canControl(user,m))return send(res,403,{error:'You only have view access.'});const b=await body(req),q=String(b.command||'').trim(),p=running.get(sid);if(!p)return send(res,400,{error:'Server offline.'});p.stdin.write(q+'\n');return send(res,200,{ok:true})}

  if(req.method==='POST'&&a==='file-upload'){
    if(!isOwner(user,m))return send(res,403,{error:'Owner only.'});
    if(running.has(sid))return send(res,400,{error:'Stop the server before uploading files.'});
    let rel='',rawName='upload.bin';try{rel=decodeURIComponent(String(req.headers['x-path']||''));rawName=decodeURIComponent(String(req.headers['x-filename']||'upload.bin'))}catch{return send(res,400,{error:'Invalid upload path or filename.'})}const filename=path.basename(rawName);
    if(!filename||filename==='.'||filename==='..'||filename==='meta.json')return send(res,400,{error:'Invalid filename.'});
    const destDir=safePath(sid,rel);if(!fs.existsSync(destDir)||!fs.statSync(destDir).isDirectory())return send(res,404,{error:'Target folder not found.'});
    const temp=path.join(DATA,'.upload-'+sid+'-'+Date.now()+'-'+crypto.randomBytes(4).toString('hex'));const out=fs.createWriteStream(temp);let size=0;
    req.on('data',c=>{size+=c.length;});
    req.pipe(out);out.on('error',()=>{try{fs.rmSync(temp,{force:true})}catch{};if(!res.headersSent)send(res,500,{error:'Upload failed.'})});
    out.on('finish',async()=>{try{
      
      const target=path.join(destDir,filename);
      if(filename.toLowerCase().endsWith('.zip')){
        const names=zipEntryNames(temp);if(names.length>100000)throw Error('ZIP contains too many entries.');
        const extract=temp+'.extract';fs.mkdirSync(extract,{recursive:true});
        try{await unzipFile(temp,extract);const check=d=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const f=path.join(d,e.name),st=fs.lstatSync(f);if(st.isSymbolicLink())throw Error('ZIP contains a symbolic link.');if(st.isDirectory())check(f)}};check(extract);
          for(const n of fs.readdirSync(extract)){const from=path.join(extract,n),to=path.join(destDir,n);if(path.resolve(to)===path.resolve(serverDir(sid),'meta.json'))continue;fs.cpSync(from,to,{recursive:true,force:true});}
        }finally{fs.rmSync(extract,{recursive:true,force:true})}
        send(res,200,{ok:true,extracted:true,entries:names.length});
      }else{fs.renameSync(temp,target);send(res,200,{ok:true,file:filename})}
    }catch(e){send(res,400,{error:e.message||'Upload failed.'})}finally{try{fs.rmSync(temp,{force:true})}catch{}}});
    return;
  }
  if(req.method==='POST'&&a==='mkdir'){if(!isOwner(user,m))return send(res,403,{error:'Owner only.'});if(running.has(sid))return send(res,400,{error:'Stop the server before changing files.'});const b=await body(req),name=String(b.name||'').trim(),rel=String(b.path||'');if(!name||name==='.'||name==='..'||/[\\/]/.test(name)||name==='meta.json')return send(res,400,{error:'Enter a valid folder name.'});const parent=safePath(sid,rel);if(!fs.existsSync(parent)||!fs.statSync(parent).isDirectory())return send(res,404,{error:'Parent folder not found.'});const target=path.join(parent,name);if(fs.existsSync(target))return send(res,409,{error:'An item with that name already exists.'});fs.mkdirSync(target);return send(res,200,{ok:true})}
  if(req.method==='GET'&&a==='file-download'){
    const rel=String(u.query.path||''),t=safePath(sid,rel);if(!fs.existsSync(t)||!fs.lstatSync(t).isFile())return send(res,404,{error:'File not found.'});
    res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Disposition':`attachment; filename="${path.basename(t).replace(/["\\r\\n]/g,'_')}"`,'Cache-Control':'no-store'});fs.createReadStream(t).pipe(res);return;
  }
  if(req.method==='POST'&&a==='zip-selected'){
    if(!canControl(user,m))return send(res,403,{error:'Control permission required.'});
    const b=await body(req,2e6),items=Array.isArray(b.paths)?b.paths:[];if(!items.length)return send(res,400,{error:'Select at least one file or folder.'});if(items.length>5000)return send(res,400,{error:'Too many selected items.'});
    const stage=path.join(DATA,'.selected-'+sid+'-'+Date.now()+'-'+crypto.randomBytes(4).toString('hex'));fs.mkdirSync(stage,{recursive:true});
    try{for(const rel0 of items){const rel=String(rel0||'').replace(/\\/g,'/');if(!rel||rel==='meta.json'||rel.startsWith('backups/'))throw Error('Protected or invalid item selected.');const src=safePath(sid,rel);if(!fs.existsSync(src))throw Error('Missing item: '+rel);const st=fs.lstatSync(src);if(st.isSymbolicLink())throw Error('Symbolic links cannot be archived.');const dst=path.join(stage,rel);fs.mkdirSync(path.dirname(dst),{recursive:true});fs.cpSync(src,dst,{recursive:true,dereference:false});}
      const out=path.join(DATA,'selected-backup-'+sid+'-'+Date.now()+'.zip');await zipDir(stage,out);res.writeHead(200,{'Content-Type':'application/zip','Content-Disposition':'attachment; filename="atlashost-selected-backup.zip"','Cache-Control':'no-store'});const rs=fs.createReadStream(out);rs.pipe(res);rs.on('close',()=>{fs.rmSync(out,{force:true});fs.rmSync(stage,{recursive:true,force:true})});rs.on('error',()=>{fs.rmSync(out,{force:true});fs.rmSync(stage,{recursive:true,force:true})});return;
    }catch(e){fs.rmSync(stage,{recursive:true,force:true});return send(res,400,{error:e.message})}
  }
  if(req.method==='POST'&&a==='upload-jar'){if(!isOwner(user,m))return send(res,403,{error:'Owner only.'});if(running.has(sid))return send(res,400,{error:'Stop the server before uploading or replacing server files.'});const filename=String(req.headers['x-filename']||'server.jar').replace(/[^a-zA-Z0-9._-]/g,'_');const target=path.join(serverDir(sid),filename);if(!target.startsWith(path.resolve(serverDir(sid))+path.sep))return send(res,400,{error:'Invalid filename.'});const out=fs.createWriteStream(target);req.pipe(out);out.on('finish',()=>send(res,200,{ok:true,file:filename}));out.on('error',()=>send(res,500,{error:'Upload failed.'}));return}
  if(req.method==='POST'&&a==='eula'){if(!isOwner(user,m))return send(res,403,{error:'Owner only.'});fs.writeFileSync(path.join(serverDir(sid),'eula.txt'),'eula=true\n');return send(res,200,{ok:true})}
  if(req.method==='GET'&&a==='files'){const rel=String(u.query.path||''),t=safePath(sid,rel);if(!fs.existsSync(t)||!fs.statSync(t).isDirectory())return send(res,404,{error:'Directory not found.'});const files=fs.readdirSync(t,{withFileTypes:true}).map(x=>{const fp=path.join(t,x.name),st=fs.lstatSync(fp);return{name:x.name,type:st.isDirectory()?'directory':'file',size:st.isFile()?st.size:0,editable:st.isFile()&&st.size<=800000&&!['.jar','.zip','.png','.jpg','.jpeg','.gif','.webp','.dat','.mca','.sqlite','.db','.gz'].includes(path.extname(x.name).toLowerCase())}}).sort((a,b)=>a.type===b.type?a.name.localeCompare(b.name):a.type==='directory'?-1:1);return send(res,200,{path:rel,files})}
  if(req.method==='GET'&&a==='file'){const rel=String(u.query.path||''),t=safePath(sid,rel);if(!fs.existsSync(t)||!fs.lstatSync(t).isFile())return send(res,404,{error:'File not found.'});const b=fs.readFileSync(t);if(b.length>800000)return send(res,413,{error:'File is too large to edit in the browser. Download it instead.'});if(b.includes(0))return send(res,415,{error:'This is a binary file. Download it instead of editing it as text.'});return send(res,200,{path:rel,content:b.toString('utf8')})}
  if(req.method==='PUT'&&a==='file'){if(!canControl(user,m))return send(res,403,{error:'Control permission required.'});const b=await body(req,1000000),t=safePath(sid,b.path||'');if(!fs.existsSync(t)||!fs.statSync(t).isFile())return send(res,404,{error:'File not found.'});fs.writeFileSync(t,String(b.content||''));return send(res,200,{ok:true})}
  if(req.method==='DELETE'&&a==='file'){if(!isOwner(user,m))return send(res,403,{error:'Owner only.'});if(running.has(sid))return send(res,400,{error:'Stop the Minecraft server before deleting files.'});const rel=String(u.query.path||'').replace(/\\/g,'/');if(!rel||rel==='meta.json'||rel==='backups'||rel.startsWith('backups/'))return send(res,400,{error:'This protected path cannot be deleted here.'});const t=safePath(sid,rel);if(!fs.existsSync(t)||t===path.resolve(serverDir(sid)))return send(res,404,{error:'Not found.'});fs.rmSync(t,{recursive:true,force:true});return send(res,200,{ok:true})}
  if(req.method==='POST'&&a==='auth'){if(!isOwner(user,m))return send(res,403,{error:'Owner only.'});const b=await body(req);if(running.has(sid))return send(res,400,{error:'Stop the server first.'});writeProps(sid,'online-mode',b.online?'true':'false');return send(res,200,{ok:true})}
  if(req.method==='POST'&&a==='whitelist'){if(!canControl(user,m))return send(res,403,{error:'Control permission required.'});const b=await body(req),enable=!!b.enabled;writeProps(sid,'white-list',enable?'true':'false');const p=running.get(sid);if(p)p.stdin.write('whitelist reload\n');return send(res,200,{ok:true,enabled:enable})}
  if(req.method==='POST'&&a==='access'){if(!isOwner(user,m))return send(res,403,{error:'Owner only.'});const b=await body(req),name=String(b.username||'').trim();if(!name)return send(res,400,{error:'Username required.'});let list=m.access||[];if(list.some(x=>x.username.toLowerCase()===name.toLowerCase()))return send(res,409,{error:'User already has access.'});list.push({username:name,role:'control'});m.access=list;wj(path.join(serverDir(sid),'meta.json'),m);return send(res,200,{ok:true,access:list})}
  if(req.method==='DELETE'&&a==='access'){if(!isOwner(user,m))return send(res,403,{error:'Owner only.'});const name=String(u.query.username||'');m.access=(m.access||[]).filter(x=>x.username.toLowerCase()!==name.toLowerCase());wj(path.join(serverDir(sid),'meta.json'),m);return send(res,200,{ok:true,access:m.access})}
  if(req.method==='GET'&&a==='access')return send(res,200,{owner:rj(USERS,[]).find(x=>x.id===m.ownerId)?.username||'Unknown',access:m.access||[]})
  if(req.method==='GET'&&a==='plugins/search'){if(!['paper','purpur'].includes(String(m.software||'').toLowerCase()))return send(res,400,{error:'The plugin installer requires Paper-compatible server software.'});try{return send(res,200,{plugins:await pluginSearch(u.query.q||'',u.query.version||m.minecraftVersion)})}catch(e){return send(res,502,{error:e.message})}}
  if(req.method==='POST'&&a==='plugins/install'){if(!canControl(user,m))return send(res,403,{error:'Control permission required.'});try{const b=await body(req);return send(res,200,{ok:true,result:await pluginInstall(sid,b.projectId,b.version||m.minecraftVersion)})}catch(e){return send(res,400,{error:e.message})}}
  if(req.method==='GET'&&a==='plugins')return send(res,200,{plugins:fs.existsSync(path.join(serverDir(sid),'plugins'))?fs.readdirSync(path.join(serverDir(sid),'plugins')):[]})
  if(req.method==='POST'&&a==='world-upload'){if(!isOwner(user,m))return send(res,403,{error:'Owner only.'});if(running.has(sid))return send(res,400,{error:'Stop the server before replacing worlds.'});const world=String(req.headers['x-world']||'world'),allowed=['world','world_nether','world_the_end'];if(!allowed.includes(world))return send(res,400,{error:'Invalid world name.'});const tmpRoot=path.join(serverDir(sid),'.world-import-'+Date.now()),zip=path.join(tmpRoot,'upload.zip');fs.mkdirSync(tmpRoot,{recursive:true});const out=fs.createWriteStream(zip);req.pipe(out);out.on('finish',async()=>{try{const names=zipEntryNames(zip);if(names.length>100000)throw Error('ZIP contains too many entries.');const extract=path.join(tmpRoot,'extract');fs.mkdirSync(extract);await unzipFile(zip,extract);const check=d=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const f=path.join(d,e.name),st=fs.lstatSync(f);if(st.isSymbolicLink())throw Error('ZIP contains a symbolic link.');if(st.isDirectory())check(f)}};check(extract);const entries=fs.readdirSync(extract);let source=extract;if(entries.length===1&&fs.statSync(path.join(extract,entries[0])).isDirectory())source=path.join(extract,entries[0]);const target=path.join(serverDir(sid),world),staging=path.join(serverDir(sid),'.'+world+'-new-'+Date.now());fs.mkdirSync(staging,{recursive:true});for(const n of fs.readdirSync(source))fs.cpSync(path.join(source,n),path.join(staging,n),{recursive:true});if(fs.existsSync(target))fs.rmSync(target,{recursive:true,force:true});fs.renameSync(staging,target);fs.rmSync(tmpRoot,{recursive:true,force:true});send(res,200,{ok:true,world})}catch(e){try{fs.rmSync(tmpRoot,{recursive:true,force:true})}catch{}send(res,400,{error:e.message})}});return}
  if(req.method==='GET'&&a==='world-download'){if(!canControl(user,m))return send(res,403,{error:'Control permission required.'});const world=String(u.query.world||'world'),allowed=['world','world_nether','world_the_end'];if(!allowed.includes(world))return send(res,400,{error:'Invalid world name.'});const src=path.join(serverDir(sid),world);if(!fs.existsSync(src))return send(res,404,{error:'World not found.'});const out=path.join(serverDir(sid),'.atlas-'+world+'.zip');try{await zipDir(src,out);res.writeHead(200,{'Content-Type':'application/zip','Content-Disposition':`attachment; filename="${world}.zip"`});fs.createReadStream(out).pipe(res).on('close',()=>fs.rmSync(out,{force:true}));}catch(e){send(res,500,{error:e.message})}return}
  if(req.method==='POST'&&a==='restore-backup'){if(!isOwner(user,m))return send(res,403,{error:'Owner only.'});if(running.has(sid))return send(res,400,{error:'Stop the Minecraft server before restoring a backup.'});const tmp=path.join(DATA,'.upload-restore-'+sid+'-'+Date.now());fs.mkdirSync(tmp,{recursive:true});const zip=path.join(tmp,'backup.zip');const out=fs.createWriteStream(zip);let size=0;req.on('data',c=>{size+=c.length;});req.pipe(out);out.on('finish',async()=>{try{if(size<22)throw Error('Uploaded file is too small to be a ZIP archive.');await restoreBackupZip(sid,zip);send(res,200,{ok:true,message:'Backup restored. A safety backup was created first.'});}catch(e){send(res,400,{error:e.message});}finally{fs.rmSync(tmp,{recursive:true,force:true});}});out.on('error',()=>{fs.rmSync(tmp,{recursive:true,force:true});send(res,500,{error:'Backup upload failed.'})});return}
  if(req.method==='POST'&&a==='backup'){if(!canControl(user,m))return send(res,403,{error:'Control permission required.'});try{const p=running.get(sid);if(p){try{p.stdin.write('save-all flush\n')}catch{}await new Promise(r=>setTimeout(r,1500));}const out=await backupServer(sid,'manual');return send(res,200,{ok:true,file:path.basename(out)})}catch(e){return send(res,500,{error:e.message})}}
  if(req.method==='GET'&&a==='backups'){const d=path.join(serverDir(sid),'backups');fs.mkdirSync(d,{recursive:true});return send(res,200,{backups:fs.readdirSync(d).filter(x=>x.endsWith('.zip')).sort().reverse()})}
  if(req.method==='DELETE'&&a==='server'){if(!isOwner(user,m))return send(res,403,{error:'Owner only.'});stop(sid);setTimeout(()=>fs.rmSync(serverDir(sid),{recursive:true,force:true}),100);return send(res,200,{ok:true})}
 }
 const file=p==='/'?'/index.html':p,full=path.resolve(ROOT,'public',file.replace(/^\/+/,'')),pub=path.resolve(ROOT,'public');if(!full.startsWith(pub+path.sep)&&full!==pub)return send(res,403,'Forbidden','text/plain');if(!fs.existsSync(full)||!fs.statSync(full).isFile())return send(res,404,'Not found','text/plain');const ext=path.extname(full),types={'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.json':'application/json'};return send(res,200,fs.readFileSync(full),types[ext]||'text/plain');
}catch(e){console.error(e);send(res,500,{error:e.message||'Internal server error'})}});
function login(res,x){const t=crypto.randomBytes(32).toString('hex'),ss=rj(SESS,{});ss[t]=x.id;wj(SESS,ss);res.setHeader('Set-Cookie',`atlas_session=${t}; HttpOnly; SameSite=Lax; Path=/`);return send(res,200,{user:{id:x.id,username:x.username,email:x.email}})}
function getAddresses(){const a=[];for(const n of Object.values(os.networkInterfaces()))for(const x of n||[])if(x.family==='IPv4'&&!x.internal)a.push(x.address);return a}
server.requestTimeout=0;
server.timeout=0;
server.listen(3000,()=>console.log('AtlasHost v0.5.8 running at http://localhost:3000'));
