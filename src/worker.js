// Safana Connect API on Cloudflare: Worker + D1 (database) + R2 (pictures) + Durable Object (realtime).
// Every permission check lives here. The browser is never trusted.
const J=(o,s=200,h={})=>new Response(JSON.stringify(o),{status:s,headers:{"Content-Type":"application/json","Cache-Control":"no-store",...h}});
const now=()=>Date.now();
const hex=b=>[...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,"0")).join("");
const unhex=h=>new Uint8Array(h.match(/../g).map(x=>parseInt(x,16)));
const rid=p=>p+hex(crypto.getRandomValues(new Uint8Array(12)));
const sha=async t=>hex(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(t)));
const pbk=async(pw,salt)=>{const k=await crypto.subtle.importKey("raw",new TextEncoder().encode(pw),"PBKDF2",false,["deriveBits"]);return hex(await crypto.subtle.deriveBits({name:"PBKDF2",hash:"SHA-256",salt,iterations:100000},k,256))};
const same=(a,b)=>{if(a.length!==b.length)return false;let d=0;for(let i=0;i<a.length;i++)d|=a.charCodeAt(i)^b.charCodeAt(i);return d===0};
const str=(v,max)=>String(v??"").trim().slice(0,max);
const EMAIL=/^[^\s@]+@[^\s@]+\.[^\s@]+$/,UN=/^[a-z0-9_]{3,30}$/;
const body=async r=>{try{const b=await r.json();if(b&&typeof b==="object")return b}catch{}throw J({error:"Invalid request"},400)};
const need=c=>{if(!c.u)throw J({error:"Please log in"},401);return c.u};
const staff=u=>u.role==="admin"||u.role==="chairman";
const normPhone=v=>{let p=String(v||"").replace(/[\s\-().]/g,"");if(/^0\d{10}$/.test(p))p="+234"+p.slice(1);else if(/^234\d{10}$/.test(p))p="+"+p;return /^\+?\d{10,15}$/.test(p)?p:""};
const mediaUrl=k=>k?"/api/media/"+k:"";
const q=(c,sql,...b)=>c.env.DB.prepare(sql).bind(...b);
const pub=u=>({id:u.id,name:u.name,user:u.username,bio:u.bio||"",loc:u.location||"",avatar:mediaUrl(u.avatar_key),cover:mediaUrl(u.cover_key),verified:u.role==="chairman"});
const me=u=>({...pub(u),email:u.email,phone:u.phone||"",role:u.role,manager:!!u.is_manager,settings:JSON.parse(u.settings||"{}")});
const hub=env=>env.HUB.get(env.HUB.idFromName("main"));
const emit=(env,event,to)=>hub(env).fetch("https://hub/emit",{method:"POST",body:JSON.stringify({event,to})}).catch(()=>{});
const blocked=async(c,a,b)=>!!await q(c,"SELECT 1 FROM user_relations WHERE kind='block' AND ((user_id=?1 AND target_id=?2) OR (user_id=?2 AND target_id=?1))",a,b).first();
const ownMedia=async(c,key,uid,scope,conv=0)=>!!await q(c,"SELECT 1 FROM media WHERE key=? AND owner_id=? AND scope=? AND COALESCE(conv_id,0)=?",key,uid,scope,conv).first();
const privUnread=async(c,uid)=>(await q(c,"SELECT COUNT(*) n FROM private_messages m JOIN private_conversation_participants p ON p.conversation_id=m.conversation_id AND p.user_id=?1 WHERE m.sender_id<>?1 AND m.id>p.last_read_id",uid).first()).n;
const part=async(c,id)=>{if(!await q(c,"SELECT 1 FROM private_conversation_participants WHERE conversation_id=? AND user_id=?",id,c.u.id).first())throw J({error:"Not found"},404)};

const routes=[];const route=(m,p,fn)=>routes.push([m,new RegExp("^"+p+"$"),fn]);

async function startSession(c,u,status=200){
  const t=hex(crypto.getRandomValues(new Uint8Array(32))),ua=str(c.req.headers.get("User-Agent"),200),n=now();
  await c.env.DB.batch([
    q(c,"INSERT INTO sessions(token_hash,user_id,user_agent,created_at,expires_at) VALUES(?,?,?,?,?)",await sha(t),u.id,ua,n,n+2592e6),
    q(c,"INSERT INTO login_activity(user_id,user_agent,created_at) VALUES(?,?,?)",u.id,ua,n)]);
  return J({user:me(u)},status,{"Set-Cookie":`sc=${t}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000`});
}
const cookie=r=>Object.fromEntries((r.headers.get("Cookie")||"").split(/;\s*/).map(x=>x.split("=")));
async function who(req,env){const t=cookie(req).sc;if(!t)return null;const h=await sha(t);
  const u=await env.DB.prepare("SELECT u.*,s.token_hash th FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? AND u.status='active'").bind(h,now()).first();return u||null}

// ---------- social: posts, comments, likes, shares, follows, stories, reels, search, requests, projects, banners, admin ----------
const bucket=env=>env.MEDIA||env.MEDIA_BUCKET;
const adm=c=>{const u=need(c);if(u.role!=="admin")throw J({error:"Not allowed"},403);return u};
const bnr=c=>{const u=need(c);if(u.role!=="admin"&&!u.is_manager)throw J({error:"Not allowed"},403);return u}; // banner: Admin or Super Admin (is_manager)
const canContent=u=>staff(u)||!!u.is_manager; // projects: Admin, Chairman or Super Admin
const J2=a=>JSON.stringify(a);
const UC="u.id,u.name,u.username,u.bio,u.location,u.avatar_key,u.cover_key,u.role,u.status,u.followers_adjust fa,u.is_manager mg,u.is_verified vf,u.created_at jn,(SELECT COUNT(*) FROM follows f WHERE f.following_id=u.id) fc,(SELECT COUNT(*) FROM follows f WHERE f.follower_id=u.id) gc";
const uo=r=>({id:r.id,name:r.name,user:r.username,bio:r.bio||"",loc:r.location||"",avatar:mediaUrl(r.avatar_key),cover:mediaUrl(r.cover_key),verified:!!r.vf,joined:r.jn,role:r.role,status:r.status,manager:!!r.mg,followers:r.fc+(r.fa||0),following:r.gc,isFollowing:!!r.isf});
const usersByIds=async(c,ids)=>{const out={};if(!ids.length)return out;for(const r of(await q(c,`SELECT ${UC},EXISTS(SELECT 1 FROM follows x WHERE x.follower_id=?2 AND x.following_id=u.id) isf FROM users u WHERE u.id IN (SELECT value FROM json_each(?1))`,J2([...new Set(ids)]),c.u?c.u.id:"").all()).results)out[r.id]=uo(r);return out};
const note=async(c,to,text,ref="")=>{if(!to||to===c.u.id)return;await q(c,"INSERT INTO notifications(user_id,kind,message,ref,created_at) VALUES(?,?,?,?,?)",to,"social",text,ref,now()).run();await emit(c.env,{t:"note"},[to])};
const by=(a,k)=>a.reduce((m,x)=>((m[x[k]]=m[x[k]]||[]).push(x),m),{});
const PSEL="SELECT p.id,p.author_id,p.body,p.is_official,p.created_at,p.likes_adjust,p.bg,p.sound_id,p.sound_mute,p.effect_id,p.group_id,p.gstatus,p.pinned,p.announcement FROM posts p JOIN users a ON a.id=p.author_id";
const BGK=["royal","purple","crimson","emerald","gold","sunset","ocean","midnight","paper","dots","stripes","waves","ornate","apc","pdp","adc","apga"];
const VISB="a.status='active' AND p.author_id NOT IN (SELECT target_id FROM user_relations WHERE user_id=?2 AND kind IN ('block','mute')) AND p.author_id NOT IN (SELECT user_id FROM user_relations WHERE target_id=?2 AND kind='block')";
const VIS=VISB+" AND p.group_id IS NULL"; // group posts are shown only inside their group
async function shapePosts(c,rows){
  if(!rows.length)return{posts:[],users:{}};
  const j=J2(rows.map(r=>r.id)),IN="post_id IN (SELECT value FROM json_each(?1))";
  const[md,lk,cm,sh,sv,pv,cl]=(await c.env.DB.batch([
    q(c,`SELECT post_id,media_key,kind FROM post_media WHERE ${IN} ORDER BY id`,j),
    q(c,`SELECT post_id,user_id FROM likes WHERE ${IN} ORDER BY created_at`,j),
    q(c,`SELECT id,post_id,parent_id,author_id,body,created_at FROM comments WHERE ${IN} ORDER BY id`,j),
    q(c,`SELECT post_id,user_id FROM post_shares WHERE ${IN}`,j),
    q(c,`SELECT post_id FROM saved_posts WHERE user_id=?2 AND ${IN}`,j,c.u.id),
    q(c,`SELECT post_id,kind,COUNT(*) n FROM post_views WHERE ${IN} GROUP BY post_id,kind`,j),
    q(c,"SELECT cl.comment_id,cl.user_id FROM comment_likes cl JOIN comments c ON c.id=cl.comment_id WHERE c.post_id IN (SELECT value FROM json_each(?1))",j)])).map(x=>x.results);
  const PV=by(pv,"post_id"),CL=by(cl,"comment_id"),cls=id=>(CL[id]||[]).map(x=>x.user_id);
  const M=by(md,"post_id"),L=by(lk,"post_id"),C=by(cm,"post_id"),S=by(sh,"post_id"),sv_=new Set(sv.map(x=>x.post_id));
  const users=await usersByIds(c,[...rows.map(r=>r.author_id),...lk.map(x=>x.user_id),...cm.map(x=>x.author_id),...sh.map(x=>x.user_id)]);
  const sid=[...new Set(rows.map(r=>r.sound_id).filter(Boolean))],fid=[...new Set(rows.map(r=>r.effect_id).filter(Boolean))],SD={},FX={};
  if(sid.length)for(const s of(await q(c,"SELECT id,title,artist,cover_key,audio_key,audio_url FROM sounds WHERE is_active=1 AND id IN (SELECT value FROM json_each(?1))",J2(sid)).all()).results)SD[s.id]={id:s.id,title:s.title,artist:s.artist||"",cover:mediaUrl(s.cover_key),url:s.audio_url||mediaUrl(s.audio_key)};
  if(fid.length)for(const f of(await q(c,"SELECT id,name,css FROM effects WHERE is_active=1 AND id IN (SELECT value FROM json_each(?1))",J2(fid)).all()).results)FX[f.id]={id:f.id,name:f.name,css:f.css};
  return{users,posts:rows.map(r=>{const cs=C[r.id]||[];return{id:r.id,author:r.author_id,sound:SD[r.sound_id]?{...SD[r.sound_id],mute:!!r.sound_mute}:null,fx:FX[r.effect_id]||null,gid:r.group_id||null,gst:r.gstatus||"published",pinned:!!r.pinned,ann:!!r.announcement,body:(r.body||"").trim(),t:r.created_at,official:!!r.is_official,adj:r.likes_adjust,bg:r.bg||"",views:{post:((PV[r.id]||[]).find(v=>v.kind==="post")||{}).n||0,reel:((PV[r.id]||[]).find(v=>v.kind==="reel")||{}).n||0},
    media:(M[r.id]||[]).map(m=>({url:mediaUrl(m.media_key),kind:m.kind})),likes:(L[r.id]||[]).map(x=>x.user_id),shares:(S[r.id]||[]).map(x=>x.user_id),saved:sv_.has(r.id),
    comments:cs.filter(x=>!x.parent_id).map(x=>({id:x.id,a:x.author_id,txt:x.body,t:x.created_at,likes:cls(x.id),rep:cs.filter(y=>y.parent_id===x.id).map(y=>({id:y.id,a:y.author_id,txt:y.body,t:y.created_at,likes:cls(y.id)}))}))}})}}
async function dropPost(c,id){for(const k of(await q(c,"SELECT media_key k FROM post_media WHERE post_id=?",id).all()).results){await bucket(c.env).delete(k.k);await q(c,"DELETE FROM media WHERE key=?",k.k).run()}await q(c,"DELETE FROM posts WHERE id=?",id).run()}
async function convWith(c,uid,t){
  if(t===uid||!await q(c,"SELECT 1 FROM users WHERE id=? AND status='active'",t).first()||await blocked(c,uid,t))return 0;
  const key=[uid,t].sort().join(":");let cv=await q(c,"SELECT id FROM private_conversations WHERE pair_key=?",key).first();
  if(!cv){const r=await q(c,"INSERT INTO private_conversations(pair_key,created_at) VALUES(?,?)",key,now()).run(),id=r.meta.last_row_id;
    await c.env.DB.batch([q(c,"INSERT INTO private_conversation_participants(conversation_id,user_id,created_at) VALUES(?,?,?)",id,uid,now()),q(c,"INSERT INTO private_conversation_participants(conversation_id,user_id,created_at) VALUES(?,?,?)",id,t,now())]);cv={id}}
  return cv.id}
async function sendDM(c,u,t,text){const cv=await convWith(c,u.id,t);if(!cv||!text)return;
  const r=await q(c,"INSERT INTO private_messages(conversation_id,sender_id,body,created_at) VALUES(?,?,?,?)",cv,u.id,text,now()).run();
  await q(c,"UPDATE private_conversation_participants SET last_read_id=? WHERE conversation_id=? AND user_id=?",r.meta.last_row_id,cv,u.id).run();
  await emit(c.env,{t:"priv",conv:cv,msg:shape(await q(c,PRIV+" WHERE m.id=?",r.meta.last_row_id).first())},[u.id,t])}

route("GET","/feed",async c=>{const u=need(c),off=c.url.searchParams.get("official")==="1"?1:0;
  return J(await shapePosts(c,(await q(c,`${PSEL} WHERE p.is_official=?1 AND ${VIS} ORDER BY p.id DESC LIMIT 60`,off,u.id).all()).results))});
route("GET","/saved",async c=>{const u=need(c);
  return J(await shapePosts(c,(await q(c,`${PSEL} JOIN saved_posts s ON s.post_id=p.id WHERE s.user_id=?2 AND ${VIS} ORDER BY s.created_at DESC LIMIT 60`,0,u.id).all()).results))});
route("GET","/reels",async c=>{const u=need(c);
  return J(await shapePosts(c,(await q(c,`${PSEL} WHERE EXISTS(SELECT 1 FROM post_media m WHERE m.post_id=p.id AND m.kind='video') AND ${VIS} ORDER BY RANDOM() LIMIT 20`,0,u.id).all()).results))});
route("GET","/posts/(\\d+)",async c=>{const u=need(c),gt=await postGate(c,u,+c.p[0],"read");if(gt.err)return gt.err;const r=(await q(c,`${PSEL} WHERE p.id=?1 AND ${VISB}`,+c.p[0],u.id).all()).results;
  if(!r.length)return J({error:"Not found"},404);const d=await shapePosts(c,r);return J({post:d.posts[0],users:d.users})});
route("POST","/posts",async c=>{
  const u=need(c),b=await body(c.req),t=str(b.body,2000),keys=(Array.isArray(b.media)?b.media:[]).slice(0,5).map(k=>str(k,120));
  if(!t&&!keys.length)return J({error:"Write something or add a picture or video"},400);
  const bg=b.bg?str(b.bg,20):"";if(bg&&(!BGK.includes(bg)||keys.length||t.length>280))return J({error:"Colourful backgrounds are for short text posts (280 characters)"},400);
  const kinds=[];for(const k of keys){const m=await q(c,"SELECT kind FROM media WHERE key=? AND owner_id=? AND scope='post'",k,u.id).first();if(!m)return J({error:"Invalid attachment"},400);kinds.push(m.kind)}
  if(kinds.includes("video")&&kinds.length>1)return J({error:"Add up to 5 pictures, or one video"},400);
  const sdId=Math.floor(+b.soundId)||0,fxId=Math.floor(+b.effectId)||0;
  if(sdId){if(!kinds.includes("video"))return J({error:"Sounds can be added to videos and reels"},400);if(!await q(c,"SELECT 1 FROM sounds WHERE id=? AND is_active=1 AND visibility='public'",sdId).first())return J({error:"This sound is not available"},400)}
  if(fxId){if(!kinds.length)return J({error:"Effects are for pictures and videos"},400);if(!await q(c,"SELECT 1 FROM effects WHERE id=? AND is_active=1 AND visibility='public'",fxId).first())return J({error:"This effect is not available"},400)}
  const gid=Math.floor(+b.groupId)||0;let gst="published",ann=0,ga=null;
  if(gid){ga=await gAccess(c,u,gid);if(ga.err)return ga.err;const g=ga.g;if(g.status!=="active")return J({error:"This group is suspended"},403);if(!ga.mem&&!ga.pa)return J({error:"Join the group to post"},403);
    if(g.who_posts==="staff"&&!ga.staff)return J({error:"Only the group staff can post here"},403);if(g.post_mode==="approval"&&!ga.staff)gst="pending";
    if(b.announcement){if(!ga.manager)return J({error:"Only the owner and admins can post announcements"},403);ann=1}}
  const off=!gid&&b.official&&staff(u)?1:0,r=await q(c,"INSERT INTO posts(author_id,body,is_official,bg,created_at,sound_id,sound_mute,effect_id,group_id,gstatus,pinned,announcement) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",u.id,t||" ",off,bg||null,now(),sdId||null,sdId&&b.soundMute?1:0,fxId||null,gid||null,gst,ann,ann).run(),id=r.meta.last_row_id;
  if(keys.length)await c.env.DB.batch(keys.map((k,i)=>q(c,"INSERT INTO post_media(post_id,media_key,kind) VALUES(?,?,?)",id,k,kinds[i])));
  if(off){await q(c,"INSERT INTO notifications(user_id,kind,message,created_at) SELECT id,'official',?,? FROM users WHERE status='active' AND id<>?",`New announcement from ${u.name}`,now(),u.id).run();await emit(c.env,{t:"note"})}
  if(gid){if(gst==="pending")await gNotify(c,gid,["owner","admin","moderator"],`${u.name} has a post waiting for approval in ${ga.g.name}.`,u.id);else if(ann)await gNotify(c,gid,["owner","admin","moderator","member"],`New announcement in ${ga.g.name}`,u.id);return J({id,status:gst},201)}
  await tagPost(c,id,t);await emit(c.env,{t:"np"});return J({id},201)});
route("DELETE","/posts/(\\d+)",async c=>{const u=need(c),id=+c.p[0],p=await q(c,"SELECT author_id FROM posts WHERE id=?",id).first();
  if(!p)return J({error:"Not found"},404);if(p.author_id!==u.id&&u.role!=="admin")return J({error:"Not allowed"},403);await dropPost(c,id);return J({ok:true})});
route("POST","/posts/(\\d+)/like",async c=>{const u=need(c),id=+c.p[0],p=await q(c,"SELECT author_id FROM posts WHERE id=?",id).first();if(!p)return J({error:"Not found"},404);{const gt=await postGate(c,u,id,"write");if(gt.err)return gt.err}
  if(await q(c,"SELECT 1 FROM likes WHERE post_id=? AND user_id=?",id,u.id).first())await q(c,"DELETE FROM likes WHERE post_id=? AND user_id=?",id,u.id).run();
  else{await q(c,"INSERT INTO likes(post_id,user_id,created_at) VALUES(?,?,?)",id,u.id,now()).run();await note(c,p.author_id,`${u.name} liked your post.`,`post:${id}`)}
  await emit(c.env,{t:"pu",id});return J({likes:(await q(c,"SELECT user_id FROM likes WHERE post_id=?",id).all()).results.map(x=>x.user_id)})});
route("POST","/posts/(\\d+)/comments",async c=>{
  const u=need(c),id=+c.p[0],b=await body(c.req),t=str(b.body,500),par=b.parent?+b.parent:null;if(!t)return J({error:"Write a comment first"},400);
  const p=await q(c,"SELECT author_id,comments_enabled FROM posts WHERE id=?",id).first();if(!p)return J({error:"Not found"},404);{const gt=await postGate(c,u,id,"write");if(gt.err)return gt.err}if(!p.comments_enabled)return J({error:"Comments are turned off"},403);
  let pa=null;if(par){pa=await q(c,"SELECT author_id,parent_id FROM comments WHERE id=? AND post_id=?",par,id).first();if(!pa)return J({error:"Not found"},404)}
  await q(c,"INSERT INTO comments(post_id,parent_id,author_id,body,created_at) VALUES(?,?,?,?,?)",id,pa?(pa.parent_id||par):null,u.id,t,now()).run();
  if(pa)await note(c,pa.author_id,`${u.name} replied to your comment.`,`post:${id}:c`);
  if(!pa||pa.author_id!==p.author_id)await note(c,p.author_id,`${u.name} commented on your post.`,`post:${id}:c`);
  for(const m of[...new Set((t.match(/@[a-z0-9_]{3,30}/gi)||[]).map(x=>x.slice(1).toLowerCase()))].slice(0,5)){const x=await q(c,"SELECT id FROM users WHERE username=?",m).first();if(x&&(!pa||x.id!==pa.author_id))await note(c,x.id,`${u.name} mentioned you in a comment.`,`post:${id}:c`)}
  await emit(c.env,{t:"pu",id});return J({ok:true},201)});
route("POST","/posts/(\\d+)/share",async c=>{const u=need(c),id=+c.p[0],b=await body(c.req),p=await q(c,"SELECT author_id FROM posts WHERE id=?",id).first();if(!p)return J({error:"Not found"},404);{const gt=await postGate(c,u,id,"read");if(gt.err)return gt.err}
  await q(c,"INSERT OR IGNORE INTO post_shares(post_id,user_id,created_at) VALUES(?,?,?)",id,u.id,now()).run();await note(c,p.author_id,`${u.name} shared your post.`,`post:${id}`);
  for(const to of(Array.isArray(b.to)?b.to:[]).slice(0,5))await sendDM(c,u,str(to,60),str(b.link,300));
  await emit(c.env,{t:"pu",id});return J({count:(await q(c,"SELECT COUNT(*) n FROM post_shares WHERE post_id=?",id).first()).n})});
route("POST","/posts/(\\d+)/save",async c=>{const u=need(c),id=+c.p[0];{const gt=await postGate(c,u,id,"read");if(gt.err)return gt.err}
  if(await q(c,"SELECT 1 FROM saved_posts WHERE user_id=? AND post_id=?",u.id,id).first()){await q(c,"DELETE FROM saved_posts WHERE user_id=? AND post_id=?",u.id,id).run();return J({saved:false})}
  await q(c,"INSERT INTO saved_posts(user_id,post_id,created_at) VALUES(?,?,?)",u.id,id,now()).run();return J({saved:true})});
route("POST","/posts/(\\d+)/report",async c=>{const u=need(c),b=await body(c.req);{const gt=await postGate(c,u,+c.p[0],"read");if(gt.err)return gt.err}
  if(!await q(c,"SELECT 1 FROM posts WHERE id=?",+c.p[0]).first())return J({error:"Not found"},404);
  await q(c,"INSERT INTO reports(post_id,reporter_id,reason,created_at) VALUES(?,?,?,?)",+c.p[0],u.id,str(b.reason,300),now()).run();return J({ok:true})});

route("GET","/users/search",async c=>{
  const u=need(c),s=str(c.url.searchParams.get("q"),60).toLowerCase();if(s.length<2)return J({users:[]});
  const rs=(await q(c,`SELECT ${UC},EXISTS(SELECT 1 FROM follows x WHERE x.follower_id=?2 AND x.following_id=u.id) isf FROM users u WHERE u.status='active' AND u.id<>?2 AND (LOWER(u.name) LIKE ?1 OR u.username LIKE ?1 OR u.email=?3 OR u.phone=?4) AND u.id NOT IN (SELECT user_id FROM user_relations WHERE target_id=?2 AND kind='block') AND u.id NOT IN (SELECT target_id FROM user_relations WHERE user_id=?2 AND kind='block') LIMIT 20`,"%"+s.replace(/[%_]/g,"")+"%",u.id,s,normPhone(s)||"-").all()).results;
  return J({users:rs.map(r=>({...uo(r),isFollowing:!!r.isf}))})});
route("GET","/users/([^/]+)",async c=>{
  const u=need(c),t=await q(c,`SELECT ${UC},EXISTS(SELECT 1 FROM follows x WHERE x.follower_id=?2 AND x.following_id=u.id) isf FROM users u WHERE u.id=?1 AND u.status='active'`,c.p[0],u.id).first();
  if(!t||await blocked(c,u.id,t.id))return J({error:"Not found"},404);
  const d=await shapePosts(c,(await q(c,`${PSEL} WHERE p.author_id=?1 AND ${VIS} ORDER BY p.id DESC LIMIT 40`,t.id,u.id).all()).results);
  const pc=(await q(c,"SELECT COUNT(*) n FROM posts WHERE author_id=? AND group_id IS NULL",t.id).first()).n;
  const[lk,cm,sh]=(await c.env.DB.batch([q(c,"SELECT COUNT(*) n FROM likes l JOIN posts p ON p.id=l.post_id WHERE p.author_id=?1 AND p.group_id IS NULL",t.id),q(c,"SELECT COUNT(*) n FROM comments x JOIN posts p ON p.id=x.post_id WHERE p.author_id=?1 AND x.author_id<>?1 AND p.group_id IS NULL",t.id),q(c,"SELECT COUNT(*) n FROM post_shares s JOIN posts p ON p.id=s.post_id WHERE p.author_id=?1 AND p.group_id IS NULL",t.id)])).map(x=>x.results[0].n);
  return J({user:{...uo(t),isFollowing:!!t.isf,postsCount:pc,stats:{likes:lk,comments:cm,shares:sh}},posts:d.posts,users:{...d.users,[t.id]:uo(t)}})});
route("POST","/follow",async c=>{const u=need(c),b=await body(c.req),t=str(b.userId,60);if(t===u.id)return J({error:"Invalid request"},400);
  if(!await q(c,"SELECT 1 FROM users WHERE id=? AND status='active'",t).first()||await blocked(c,u.id,t))return J({error:"Not found"},404);
  if(b.follow){const r=await q(c,"INSERT OR IGNORE INTO follows(follower_id,following_id,created_at) VALUES(?,?,?)",u.id,t,now()).run();if(r.meta.changes)await note(c,t,`${u.name} started following you.`,`user:${u.id}`)}
  else await q(c,"DELETE FROM follows WHERE follower_id=? AND following_id=?",u.id,t).run();return J({ok:true})});
route("GET","/notifications",async c=>{const u=need(c);
  return J({notes:(await q(c,"SELECT id,message txt,ref,is_read r,created_at t FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 60",u.id).all()).results.map(x=>({...x,read:!!x.r}))})});
route("POST","/notifications/read",async c=>{const u=need(c);await q(c,"UPDATE notifications SET is_read=1 WHERE user_id=?",u.id).run();return J({ok:true})});

route("POST","/stories",async c=>{const u=need(c),b=await body(c.req),k=str(b.media,120),m=await q(c,"SELECT kind FROM media WHERE key=? AND owner_id=? AND scope='post'",k,u.id).first();
  if(!m)return J({error:"Invalid attachment"},400);
  await q(c,"INSERT INTO stories(author_id,media_key,kind,caption,created_at) VALUES(?,?,?,?,?)",u.id,k,m.kind,str(b.caption,120),now()).run();return J({ok:true},201)});
route("GET","/stories",async c=>{const u=need(c);
  const rs=(await q(c,`SELECT s.id,s.author_id,s.media_key,s.kind,s.caption,s.created_at,(SELECT COUNT(*) FROM story_views v WHERE v.story_id=s.id) vc,EXISTS(SELECT 1 FROM story_views v WHERE v.story_id=s.id AND v.user_id=?2) sn FROM stories s JOIN users a ON a.id=s.author_id WHERE s.created_at>?3 AND a.status='active' AND s.author_id NOT IN (SELECT target_id FROM user_relations WHERE user_id=?2 AND kind IN ('block','mute')) AND s.author_id NOT IN (SELECT user_id FROM user_relations WHERE target_id=?2 AND kind='block') ORDER BY s.id DESC LIMIT 300`,0,u.id,now()-864e5).all()).results;
  const users=await usersByIds(c,rs.map(r=>r.author_id)),g={};for(const r of[...rs].reverse())(g[r.author_id]=g[r.author_id]||[]).push({id:r.id,url:mediaUrl(r.media_key),kind:r.kind,caption:r.caption||"",t:r.created_at,seen:!!r.sn||r.author_id===u.id,views:r.author_id===u.id||u.role==="admin"?r.vc:null});
  const gr=Object.entries(g).map(([id,items])=>({user:id,items}));
  for(let i=gr.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[gr[i],gr[j]]=[gr[j],gr[i]]}
  gr.sort((x,y)=>(y.user===u.id)-(x.user===u.id)); // your own story first, everyone else in random order
  return J({users,stories:gr})});
route("DELETE","/stories/(\\d+)",async c=>{const u=need(c),s=await q(c,"SELECT author_id,media_key FROM stories WHERE id=?",+c.p[0]).first();if(!s)return J({error:"Not found"},404);
  if(s.author_id!==u.id&&u.role!=="admin")return J({error:"Not allowed"},403);await bucket(c.env).delete(s.media_key);await q(c,"DELETE FROM media WHERE key=?",s.media_key).run();await q(c,"DELETE FROM stories WHERE id=?",+c.p[0]).run();return J({ok:true})});

// requests: resident -> Admin (first review) -> resident fills the full form -> Chairman decides
const rq=(r,u)=>({id:r.id,by:r.applicant_id,name:r.aname,form:r.title,st:r.status,t:r.created_at,img:mediaUrl(r.media_key),data:JSON.parse(r.details||"[]"),full:r.full_form&&(u.role!=="admin"||r.applicant_id===u.id)?JSON.parse(r.full_form):null,hasFull:!!r.full_form});
route("GET","/forms",async c=>{need(c);return J({forms:(await q(c,"SELECT id,name,fields FROM form_templates WHERE is_active=1 ORDER BY id").all()).results.map(f=>({id:f.id,name:f.name,fields:JSON.parse(f.fields||"[]")}))})});
route("GET","/requests",async c=>{const u=need(c);let w=" WHERE r.applicant_id=?1";if(u.role==="admin")w="";else if(u.role==="chairman")w=" WHERE r.full_form IS NOT NULL OR r.applicant_id=?1";
  const rs=(await q(c,"SELECT r.*,a.name aname FROM form_requests r JOIN users a ON a.id=r.applicant_id"+w+" ORDER BY r.id DESC LIMIT 200",...(w?[u.id]:[])).all()).results;return J({requests:rs.map(r=>rq(r,u))})});
route("POST","/requests",async c=>{
  const u=need(c),b=await body(c.req),t=str(b.title,100),d=str(b.description,1000),mk=str(b.media,120);if(!t||!d)return J({error:"Enter what you need and a description"},400);
  if(mk&&!await ownMedia(c,mk,u.id,"post"))return J({error:"Invalid attachment"},400);
  await q(c,"INSERT INTO form_requests(applicant_id,title,details,media_key,created_at) VALUES(?,?,?,?,?)",u.id,str(b.type,40)+": "+t,JSON.stringify([["Need",t],["Description",d],["Phone",str(b.phone,20)],["Ward",str(b.ward,80)]]),mk||null,now()).run();
  await q(c,"INSERT INTO notifications(user_id,kind,message,created_at) SELECT id,'request',?,? FROM users WHERE role='admin' AND status='active'",`New request from ${u.name}`,now()).run();return J({ok:true},201)});
route("POST","/requests/(\\d+)/full",async c=>{
  const u=need(c),b=await body(c.req),r=await q(c,"SELECT * FROM form_requests WHERE id=? AND applicant_id=?",+c.p[0],u.id).first();
  if(!r||r.status!=="Form Ready")return J({error:"This form is not ready"},400);
  const f={name:str(b.name,80),addr:str(b.addr,150),phone:str(b.phone,20),det:str(b.det,2000),img:""},mk=str(b.media,120);
  if(!f.name||!f.addr||!f.phone||!f.det)return J({error:"Complete every field"},400);
  if(mk){if(!await ownMedia(c,mk,u.id,"post"))return J({error:"Invalid attachment"},400);f.img=mediaUrl(mk)}
  await q(c,"UPDATE form_requests SET full_form=?,status='Under Review' WHERE id=?",JSON.stringify(f),r.id).run();
  await q(c,"INSERT INTO notifications(user_id,kind,message,created_at) SELECT id,'request',?,? FROM users WHERE role='chairman' AND status='active'",`New request for review: ${r.title}`,now()).run();return J({ok:true})});
route("POST","/requests/(\\d+)/decide",async c=>{
  const u=need(c),b=await body(c.req),st=str(b.status,20),r=await q(c,"SELECT * FROM form_requests WHERE id=?",+c.p[0]).first();if(!r)return J({error:"Not found"},404);
  const ok=(u.role==="admin"&&r.status==="Pending"&&["Form Ready","Rejected"].includes(st))||(u.role==="chairman"&&r.status==="Under Review"&&["Approved","Rejected"].includes(st));
  if(!ok)return J({error:"Not allowed"},403);
  await q(c,"UPDATE form_requests SET status=?,decided_by=?,decided_at=? WHERE id=?",st,u.id,now(),r.id).run();
  await q(c,"INSERT INTO notifications(user_id,kind,message,created_at) VALUES(?,?,?,?)",r.applicant_id,"request",`${r.title}: ${{"Form Ready":"accepted. Open Request and fill in the full form.",Approved:"approved by the Chairman. You can download it now.",Rejected:"not approved."}[st]}`,now()).run();
  await emit(c.env,{t:"note"},[r.applicant_id]);return J({ok:true})});

const pj=r=>({id:r.id,title:r.title,loc:r.location||"",st:r.status,pr:r.progress,start:r.start_date||"",end:r.end_date||"",d:r.description||"",img:mediaUrl(r.image_key)});
route("GET","/projects",async c=>{need(c);return J({projects:(await q(c,"SELECT * FROM projects ORDER BY id DESC").all()).results.map(pj)})});
route("POST","/projects",async c=>{const u=need(c);if(!canContent(u))return J({error:"Not allowed"},403);const b=await body(c.req),t=str(b.title,120);if(!t)return J({error:"Enter a project title"},400);
  const st=["Planned","Ongoing","Completed"].includes(b.status)?b.status:"Planned",mk=str(b.image,120);
  await q(c,"INSERT INTO projects(title,description,location,image_key,status,progress,start_date,end_date,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",t,str(b.description,500),str(b.location,80),mk||null,st,Math.min(100,Math.max(0,Math.floor(+b.progress||0))),str(b.start,10),str(b.end,10),u.id,now()).run();
  await q(c,"INSERT INTO notifications(user_id,kind,message,created_at) SELECT id,'project',?,? FROM users WHERE status='active' AND id<>?",`New project: ${t}`,now(),u.id).run();return J({ok:true},201)});
route("PATCH","/projects/(\\d+)",async c=>{const u=need(c);if(!canContent(u))return J({error:"Not allowed"},403);const b=await body(c.req),s=[],v=[];
  if(b.progress!==undefined){s.push("progress=?");v.push(Math.min(100,Math.max(0,Math.floor(+b.progress||0))))}
  if(["Planned","Ongoing","Completed"].includes(b.status)){s.push("status=?");v.push(b.status)}
  if(b.image){s.push("image_key=?");v.push(str(b.image,120))}
  if(s.length)await c.env.DB.prepare(`UPDATE projects SET ${s.join(",")} WHERE id=?`).bind(...v,+c.p[0]).run();return J({ok:true})});
route("DELETE","/projects/(\\d+)",async c=>{const u=need(c);if(!canContent(u))return J({error:"Not allowed"},403);await q(c,"DELETE FROM projects WHERE id=?",+c.p[0]).run();return J({ok:true})});

route("GET","/banners",async c=>{const u=need(c);return J({slides:(await q(c,`SELECT * FROM banner_slides ${u.role==="admin"||u.is_manager?"":"WHERE is_enabled=1"} ORDER BY position,id`).all()).results.map(r=>({t:r.title,d:r.description||"",b:r.button_text||"",on:!!r.is_enabled,sec:r.seconds,img:mediaUrl(r.image_key),key:r.image_key||""}))})});
route("PUT","/banners",async c=>{bnr(c);const b=await body(c.req),sl=(Array.isArray(b.slides)?b.slides:[]).slice(0,10);
  await c.env.DB.batch([q(c,"DELETE FROM banner_slides"),...sl.map((s,i)=>q(c,"INSERT INTO banner_slides(title,description,button_text,image_key,position,is_enabled,seconds,created_at) VALUES(?,?,?,?,?,?,?,?)",str(s.t,80)||"Slide",str(s.d,200),str(s.b,30),str(s.key,120)||null,i,s.on?1:0,Math.min(20,Math.max(2,Math.floor(+s.sec||5))),now()))]);return J({ok:true})});

// ---------- admin: full access ----------
route("GET","/admin/stats",async c=>{adm(c);const n=async s=>(await q(c,s).first()).n;
  return J({users:await n("SELECT COUNT(*) n FROM users"),posts:await n("SELECT COUNT(*) n FROM posts"),reports:await n("SELECT COUNT(*) n FROM reports WHERE resolved=0")+await n("SELECT COUNT(*) n FROM chat_reports WHERE status='open'"),requests:await n("SELECT COUNT(*) n FROM form_requests WHERE status IN ('Pending','Under Review')"),stories:await n("SELECT COUNT(*) n FROM stories")})});
route("GET","/admin/users",async c=>{adm(c);const s="%"+str(c.url.searchParams.get("q"),60).toLowerCase().replace(/[%_]/g,"")+"%";
  return J({users:(await q(c,`SELECT ${UC},u.email,u.phone,u.created_at ca FROM users u WHERE (LOWER(u.name) LIKE ?1 OR u.username LIKE ?1 OR LOWER(u.email) LIKE ?1 OR u.phone LIKE ?1) AND (?2=0 OR u.is_manager=1) AND (?3=0 OR u.is_verified=1) ORDER BY u.created_at DESC LIMIT 100`,s,c.url.searchParams.get("manager")==="1"?1:0,c.url.searchParams.get("verified")==="1"?1:0).all()).results.map(r=>({...uo(r),email:r.email,phone:r.phone||"",joined:r.ca,adj:r.fa}))})});
route("PATCH","/admin/users/([^/]+)",async c=>{
  const me_=adm(c),id=c.p[0],b=await body(c.req),t=await q(c,"SELECT id FROM users WHERE id=?",id).first();if(!t)return J({error:"Not found"},404);
  const s=[],v=[],set=(k,x)=>{s.push(k+"=?");v.push(x)};
  if(b.name!==undefined){const n=str(b.name,60);if(!n)return J({error:"Enter a name"},400);set("name",n)}
  if(b.username!==undefined){const x=str(b.username,30).toLowerCase();if(!UN.test(x))return J({error:"Invalid username"},400);set("username",x)}
  if(b.email!==undefined){const x=str(b.email,120).toLowerCase();if(!EMAIL.test(x))return J({error:"Invalid email"},400);set("email",x)}
  if(b.phone!==undefined&&b.phone!==""){const x=normPhone(b.phone);if(!x)return J({error:"Invalid phone"},400);set("phone",x)}
  if(b.bio!==undefined)set("bio",str(b.bio,200));if(b.location!==undefined)set("location",str(b.location,80));
  if(["active","suspended","deactivated"].includes(b.status)&&id!==me_.id)set("status",b.status);
  if(["user","chairman","admin"].includes(b.role)&&id!==me_.id)set("role",b.role);
  if(b.verified!==undefined)set("is_verified",b.verified?1:0); // blue tick: chosen by the Admin only
  if(b.manager!==undefined&&id!==me_.id)set("is_manager",b.manager?1:0); // Super Admin: Projects and Banner only
  if(b.followers!==undefined){const real=(await q(c,"SELECT COUNT(*) n FROM follows WHERE following_id=?",id).first()).n;set("followers_adjust",Math.max(0,Math.floor(+b.followers||0))-real)}
  if(!s.length)return J({ok:true});
  try{await c.env.DB.prepare(`UPDATE users SET ${s.join(",")} WHERE id=?`).bind(...v,id).run()}catch{return J({error:"Username, email or phone already used"},409)}
  if(b.status&&b.status!=="active")await q(c,"DELETE FROM sessions WHERE user_id=?",id).run();return J({ok:true})});
route("DELETE","/admin/users/([^/]+)",async c=>{const u=adm(c),id=c.p[0];if(id===u.id)return J({error:"You cannot delete yourself"},400);
  for(const k of(await q(c,"SELECT key FROM media WHERE owner_id=?",id).all()).results)await bucket(c.env).delete(k.key);for(const g of(await q(c,"SELECT id FROM groups WHERE owner_id=?",id).all()).results)await gDrop(c,g.id);await q(c,"DELETE FROM users WHERE id=?",id).run();return J({ok:true})});
route("GET","/admin/posts",async c=>{adm(c);const s="%"+str(c.url.searchParams.get("q"),60).toLowerCase().replace(/[%_]/g,"")+"%";
  return J(await shapePosts(c,(await q(c,`${PSEL} WHERE LOWER(p.body) LIKE ?1 OR LOWER(a.name) LIKE ?1 OR a.username LIKE ?1 ORDER BY p.id DESC LIMIT 100`,s).all()).results))});
route("PATCH","/admin/posts/(\\d+)",async c=>{adm(c);const b=await body(c.req),s=[],v=[];
  if(b.body!==undefined){const t=str(b.body,2000);if(!t)return J({error:"Post text cannot be empty"},400);s.push("body=?");v.push(t)}
  if(b.likes_adjust!==undefined){s.push("likes_adjust=?");v.push(Math.max(0,Math.floor(+b.likes_adjust||0)))}
  if(s.length)await c.env.DB.prepare(`UPDATE posts SET ${s.join(",")} WHERE id=?`).bind(...v,+c.p[0]).run();
  if(b.body!==undefined){await q(c,"DELETE FROM post_tags WHERE post_id=?",+c.p[0]).run();await tagPost(c,+c.p[0],str(b.body,2000))}return J({ok:true})});
route("GET","/admin/reports",async c=>{adm(c);
  const rs=(await q(c,"SELECT r.id,r.post_id,r.reason,r.created_at t,rp.name rname,p.body,p.author_id,a.name aname,a.username auser,(SELECT COUNT(*) FROM reports x WHERE x.post_id=r.post_id AND x.resolved=0) n FROM reports r LEFT JOIN users rp ON rp.id=r.reporter_id LEFT JOIN posts p ON p.id=r.post_id LEFT JOIN users a ON a.id=p.author_id WHERE r.resolved=0 ORDER BY n DESC,r.id DESC LIMIT 100").all()).results;
  return J({reports:rs,chat:(await q(c,"SELECT id,reported_user_id,body,reason,created_at t FROM chat_reports WHERE status='open' ORDER BY id DESC LIMIT 50").all()).results})});
route("POST","/admin/reports/(\\d+)/resolve",async c=>{adm(c);const b=await body(c.req),r=await q(c,"SELECT r.post_id,p.author_id FROM reports r LEFT JOIN posts p ON p.id=r.post_id WHERE r.id=?",+c.p[0]).first();if(!r)return J({error:"Not found"},404);
  if(b.action==="delete_post"&&r.post_id)await dropPost(c,r.post_id);
  else{if(b.action==="suspend_user"&&r.author_id){await q(c,"UPDATE users SET status='suspended' WHERE id=?",r.author_id).run();await q(c,"DELETE FROM sessions WHERE user_id=?",r.author_id).run()}
    await q(c,"UPDATE reports SET resolved=1 WHERE post_id IS ? OR id=?",r.post_id,+c.p[0]).run()}
  return J({ok:true})});
route("POST","/admin/broadcast",async c=>{adm(c);const m=str((await body(c.req)).message,200);if(!m)return J({error:"Write a message first"},400);
  await q(c,"INSERT INTO notifications(user_id,kind,message,created_at) SELECT id,'broadcast',?,? FROM users WHERE status='active'",m,now()).run();await emit(c.env,{t:"note"});return J({ok:true})});


route("POST","/notifications/(\\d+)/read",async c=>{const u=need(c);await q(c,"UPDATE notifications SET is_read=1 WHERE id=? AND user_id=?",+c.p[0],u.id).run();return J({ok:true})});
route("POST","/comments/(\\d+)/like",async c=>{const u=need(c),id=+c.p[0],cm=await q(c,"SELECT author_id,post_id FROM comments WHERE id=?",id).first();if(!cm)return J({error:"Not found"},404);{const gt=await postGate(c,u,cm.post_id,"write");if(gt.err)return gt.err}
  if(await q(c,"SELECT 1 FROM comment_likes WHERE comment_id=? AND user_id=?",id,u.id).first())await q(c,"DELETE FROM comment_likes WHERE comment_id=? AND user_id=?",id,u.id).run();
  else{await q(c,"INSERT INTO comment_likes(comment_id,user_id,created_at) VALUES(?,?,?)",id,u.id,now()).run();await note(c,cm.author_id,`${u.name} liked your comment.`,`post:${cm.post_id}:c`)}
  await emit(c.env,{t:"pu",id:cm.post_id});return J({likes:(await q(c,"SELECT user_id FROM comment_likes WHERE comment_id=?",id).all()).results.map(x=>x.user_id)})});
route("DELETE","/comments/(\\d+)",async c=>{const u=need(c),cm=await q(c,"SELECT c.author_id,c.post_id,p.author_id pa,p.group_id gid FROM comments c JOIN posts p ON p.id=c.post_id WHERE c.id=?",+c.p[0]).first();if(!cm)return J({error:"Not found"},404);
  const gm=cm.gid?await gMember(c,cm.gid,u.id):null,gstaff=!!(gm&&gm.status==="member"&&GSTAFF.includes(gm.role));
  if(cm.author_id!==u.id&&cm.pa!==u.id&&u.role!=="admin"&&!gstaff)return J({error:"Not allowed"},403);await q(c,"DELETE FROM comments WHERE id=?",+c.p[0]).run();await emit(c.env,{t:"pu",id:cm.post_id});return J({ok:true})});
route("POST","/views",async c=>{const u=need(c),b=await body(c.req),st=[];
  for(const[list,kind]of[[b.posts,"post"],[b.reels,"reel"]])for(const id of(Array.isArray(list)?list:[]).slice(0,10)){const pid=Math.floor(+id);if(pid>0)st.push(q(c,"INSERT OR IGNORE INTO post_views(post_id,user_id,kind,created_at) SELECT p.id,?2,?3,?4 FROM posts p WHERE p.id=?1 AND p.author_id<>?2",pid,u.id,kind,now()))}
  if(st.length)await c.env.DB.batch(st);return J({ok:true})});
route("POST","/stories/(\\d+)/view",async c=>{const u=need(c);await q(c,"INSERT OR IGNORE INTO story_views(story_id,user_id,created_at) SELECT s.id,?2,?3 FROM stories s WHERE s.id=?1 AND s.author_id<>?2 AND s.created_at>?4",+c.p[0],u.id,now(),now()-864e5).run();return J({ok:true})});
route("GET","/stories/(\\d+)/viewers",async c=>{const u=need(c),s=await q(c,"SELECT author_id FROM stories WHERE id=?",+c.p[0]).first();if(!s)return J({error:"Not found"},404);if(s.author_id!==u.id&&u.role!=="admin")return J({error:"Not allowed"},403);
  const rs=(await q(c,"SELECT user_id,created_at t FROM story_views WHERE story_id=? ORDER BY created_at DESC LIMIT 200",+c.p[0]).all()).results,users=await usersByIds(c,rs.map(r=>r.user_id));
  return J({viewers:rs.map(r=>({user:users[r.user_id],t:r.t})).filter(x=>x.user)})});
route("GET","/users/([^/]+)/connections",async c=>{const u=need(c),id=c.p[0],fo=c.url.searchParams.get("type")==="following";
  const ids=(await q(c,fo?"SELECT following_id uid FROM follows WHERE follower_id=?1 ORDER BY created_at DESC LIMIT 200":"SELECT follower_id uid FROM follows WHERE following_id=?1 ORDER BY created_at DESC LIMIT 200",id).all()).results.map(r=>r.uid),users=await usersByIds(c,ids);
  return J({users:ids.map(i=>users[i]).filter(x=>x&&x.status==="active")})});

// ---------- account ----------
route("POST","/register",async c=>{
  const b=await body(c.req),name=str(b.name,60),un=str(b.username,30).toLowerCase(),em=str(b.email,120).toLowerCase(),ph=normPhone(b.phone),pw=String(b.password||"");
  if(!name)return J({error:"Enter your full name"},400);
  if(!UN.test(un))return J({error:"Username: 3 to 30 letters, numbers or underscore"},400);
  if(!EMAIL.test(em))return J({error:"Enter a valid email address"},400);
  if(!ph)return J({error:"Enter a valid phone number"},400);
  if(pw.length<8||pw.length>72)return J({error:"Password must have 8 to 72 characters"},400);
  if(b.agreed!==true)return J({error:"Please agree to the Terms and Privacy Policy"},400);
  if(await q(c,"SELECT 1 FROM users WHERE username=?1 OR email=?2 OR phone=?3",un,em,ph).first())return J({error:"Username, email or phone number already used"},409);
  let role="user";
  for(const[r,e]of[["admin",c.env.ADMIN_EMAIL],["chairman",c.env.CHAIRMAN_EMAIL]])
    if(e&&em===e.toLowerCase()&&!await q(c,"SELECT 1 FROM users WHERE role=?",r).first())role=r; // only the first account with that email gets the role
  const salt=crypto.getRandomValues(new Uint8Array(16)),id=rid("usr_");
  await q(c,"INSERT INTO users(id,name,username,email,phone,pass_salt,pass_hash,role,created_at) VALUES(?,?,?,?,?,?,?,?,?)",id,name,un,em,ph,hex(salt),await pbk(pw,salt),role,now()).run();
  return startSession(c,await q(c,"SELECT * FROM users WHERE id=?",id).first(),201)});
route("POST","/login",async c=>{
  const b=await body(c.req),l=str(b.login,120).toLowerCase(),pw=String(b.password||"");
  const u=await q(c,"SELECT * FROM users WHERE username=?1 OR email=?1 OR (?2<>'' AND phone=?2)",l,normPhone(b.login)).first(),bad=J({error:"Wrong username, email or password"},401);
  if(!u)return bad;
  if(u.locked_until>now())return J({error:"Too many attempts. Try again in a few minutes."},429);
  if(u.status==="suspended")return J({error:"This account is suspended. Contact support."},403);
  if(!same(await pbk(pw,unhex(u.pass_salt)),u.pass_hash)){
    const f=u.fail_count+1;await q(c,"UPDATE users SET fail_count=?,locked_until=? WHERE id=?",f>=5?0:f,f>=5?now()+9e5:0,u.id).run();return bad}
  await q(c,"UPDATE users SET fail_count=0,locked_until=0,status='active' WHERE id=?",u.id).run(); // logging in reactivates a deactivated account
  const ae=(c.env.ADMIN_EMAIL||"").trim().toLowerCase(),ce=(c.env.CHAIRMAN_EMAIL||"").trim().toLowerCase(); // the account with the configured email holds that role, even if it registered before the email was configured
  const want=ae&&u.email===ae?"admin":ce&&u.email===ce&&u.role!=="admin"?"chairman":u.role;
  if(want!==u.role){await q(c,"UPDATE users SET role=? WHERE id=?",want,u.id).run();u.role=want}
  return startSession(c,u)});
route("POST","/logout",async c=>{const t=cookie(c.req).sc;if(t)await q(c,"DELETE FROM sessions WHERE token_hash=?",await sha(t)).run();
  return J({ok:true},200,{"Set-Cookie":"sc=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0"})});
route("GET","/me",async c=>{const u=need(c),n=await q(c,"SELECT (SELECT COUNT(*) FROM follows WHERE following_id=?1) f,(SELECT COUNT(*) FROM follows WHERE follower_id=?1) g",u.id).first();
  return J({user:{...me(u),followers:n.f+(u.followers_adjust||0),following:n.g},unread:{private:await privUnread(c,u.id)}})});
route("PUT","/settings",async c=>{const u=need(c),b=await body(c.req),s=JSON.stringify(b.settings||{});if(s.length>8000)return J({error:"Settings too large"},400);
  await q(c,"UPDATE users SET settings=? WHERE id=?",s,u.id).run();return J({ok:true})});
route("PATCH","/account",async c=>{
  const u=need(c),b=await body(c.req),s=[],v=[],set=(col,val)=>{s.push(col+"=?");v.push(val)};
  if(b.name!==undefined){const n=str(b.name,60);if(!n)return J({error:"Enter a name"},400);set("name",n)}
  if(b.username!==undefined){const x=str(b.username,30).toLowerCase();if(!UN.test(x))return J({error:"Username: 3 to 30 letters, numbers or underscore"},400);set("username",x)}
  if(b.email!==undefined){const x=str(b.email,120).toLowerCase();if(!EMAIL.test(x))return J({error:"Enter a valid email"},400);set("email",x)}
  if(b.phone!==undefined){const x=normPhone(b.phone);if(!x)return J({error:"Enter a valid phone number"},400);set("phone",x)}
  if(b.bio!==undefined)set("bio",str(b.bio,200));
  if(b.location!==undefined)set("location",str(b.location,80));
  for(const k of["avatar","cover"])if(b[k+"_key"]){const kk=str(b[k+"_key"],120);if(!await ownMedia(c,kk,u.id,"avatar"))return J({error:"Invalid picture"},400);set(k+"_key",kk)}
  if(!s.length)return J({ok:true});
  try{await c.env.DB.prepare(`UPDATE users SET ${s.join(",")} WHERE id=?`).bind(...v,u.id).run()}catch{return J({error:"Username, email or phone number already used"},409)}
  return J({ok:true})});
route("POST","/account/password",async c=>{
  const u=need(c),b=await body(c.req),n=String(b.new||"");
  if(n.length<8||n.length>72)return J({error:"Use 8 to 72 characters"},400);
  if(!same(await pbk(String(b.old||""),unhex(u.pass_salt)),u.pass_hash))return J({error:"Current password is wrong"},403);
  const salt=crypto.getRandomValues(new Uint8Array(16));
  await c.env.DB.batch([q(c,"UPDATE users SET pass_salt=?,pass_hash=? WHERE id=?",hex(salt),await pbk(n,salt),u.id),q(c,"DELETE FROM sessions WHERE user_id=? AND token_hash<>?",u.id,u.th)]);
  return J({ok:true})});
route("GET","/sessions",async c=>{const u=need(c);
  const s=(await q(c,"SELECT token_hash,user_agent ua,created_at t FROM sessions WHERE user_id=? AND expires_at>? ORDER BY created_at DESC",u.id,now()).all()).results.map(x=>({ua:x.ua,t:x.t,current:x.token_hash===u.th}));
  const l=(await q(c,"SELECT user_agent ua,created_at t FROM login_activity WHERE user_id=? ORDER BY id DESC LIMIT 10",u.id).all()).results;return J({sessions:s,logins:l})});
route("POST","/sessions/logout-others",async c=>{const u=need(c);await q(c,"DELETE FROM sessions WHERE user_id=? AND token_hash<>?",u.id,u.th).run();return J({ok:true})});
route("POST","/account/deactivate",async c=>{const u=need(c);await c.env.DB.batch([q(c,"UPDATE users SET status='deactivated' WHERE id=?",u.id),q(c,"DELETE FROM sessions WHERE user_id=?",u.id)]);
  return J({ok:true},200,{"Set-Cookie":"sc=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0"})});
route("POST","/account/delete",async c=>{
  const u=need(c),b=await body(c.req);
  if(!same(await pbk(String(b.password||""),unhex(u.pass_salt)),u.pass_hash))return J({error:"Password is wrong"},403);
  const ks=(await q(c,"SELECT key FROM media WHERE owner_id=?",u.id).all()).results;
  for(const k of ks)await bucket(c.env).delete(k.key);
  for(const g of(await q(c,"SELECT id FROM groups WHERE owner_id=?",u.id).all()).results)await gDrop(c,g.id);
  await q(c,"DELETE FROM users WHERE id=?",u.id).run(); // foreign keys remove sessions, messages, follows and the rest
  return J({ok:true},200,{"Set-Cookie":"sc=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0"})});
route("GET","/users/([^/]+)",async c=>{const u=need(c),t=await q(c,"SELECT * FROM users WHERE id=? AND status='active'",c.p[0]).first();
  if(!t||await blocked(c,u.id,t.id))return J({error:"Not found"},404);return J({user:pub(t)})});
route("POST","/relations",async c=>{
  const u=need(c),b=await body(c.req),k=str(b.kind,10),t=str(b.target,60);
  if(!["block","mute","restrict"].includes(k)||t===u.id)return J({error:"Invalid request"},400);
  if(b.add)await q(c,"INSERT OR IGNORE INTO user_relations(user_id,target_id,kind,created_at) VALUES(?,?,?,?)",u.id,t,k,now()).run();
  else await q(c,"DELETE FROM user_relations WHERE user_id=? AND target_id=? AND kind=?",u.id,t,k).run();
  return J({ok:true})});

// ---------- pictures (R2) ----------
const sniff=s=>(s[0]===0xFF&&s[1]===0xD8&&s[2]===0xFF)?"image/jpeg":(s[0]===0x89&&s[1]===0x50&&s[2]===0x4E&&s[3]===0x47)?"image/png":(s[0]===0x52&&s[1]===0x49&&s[8]===0x57&&s[9]===0x45)?"image/webp":"";
async function mp4Seconds(f){const parts=[f.slice(0,1e6)];if(f.size>1e6)parts.push(f.slice(Math.max(1e6,f.size-1e6)));
  for(const p of parts){const u=new Uint8Array(await p.arrayBuffer()),i=new TextDecoder("latin1").decode(u).indexOf("mvhd");if(i<0)continue;
    const v=new DataView(u.buffer),ver=u[i+4],ts=v.getUint32(i+(ver?24:16)),du=ver?Number(v.getBigUint64(i+28)):v.getUint32(i+20);return ts?du/ts:0}return 0}
route("POST","/media",async c=>{
  const u=need(c),sc=c.url.searchParams.get("scope"),conv=+(c.url.searchParams.get("conv")||0);
  if(!["public","private","avatar","post","support","market"].includes(sc))return J({error:"Invalid scope"},400);
  if(sc==="market")await mkRate(c,"SELECT COUNT(*) n FROM media WHERE owner_id=? AND market=1 AND created_at>?",60,u.id,now()-36e5);
  if(sc==="private")await part(c,conv);
  if(+(c.req.headers.get("Content-Length")||0)>16e6)return J({error:"File is too large"},413);
  const f=(await c.req.formData()).get("file");if(!f||typeof f==="string")return J({error:"No file"},400);
  const head=new Uint8Array(await f.slice(0,12).arrayBuffer());let ct=sniff(head),kind="image";
  if(!ct&&head[4]===0x66&&head[5]===0x74&&head[6]===0x79&&head[7]===0x70){ct="video/mp4";kind="video"}
  if(!ct)return J({error:"Use a JPG, PNG or WebP picture, or an MP4 video"},400);
  if(kind==="image"&&f.size>3e6)return J({error:"Picture is too large (3 MB maximum)"},413);
  if(kind==="video"){if((sc!=="post"&&sc!=="market")||f.size>15e6)return J({error:"Video must be an MP4 under 15 MB"},413);
    const d=await mp4Seconds(f);if(!d)return J({error:"Could not read the video length"},400);if(d>30.5)return J({error:"Video must be 30 seconds or shorter"},400)}
  const key=`${u.id}/${crypto.randomUUID()}`;
  await bucket(c.env).put(key,await f.arrayBuffer(),{httpMetadata:{contentType:ct}});
  await q(c,"INSERT INTO media(key,owner_id,scope,conv_id,kind,created_at,market) VALUES(?,?,?,?,?,?,?)",key,u.id,sc==="market"?"post":sc,sc==="private"?conv:null,kind,now(),sc==="market"?1:0).run(); // Marketplace pictures are stored as public post media and flagged market=1
  return J({key,url:mediaUrl(key),kind},201)});
route("GET","/media/(.+)",async c=>{
  const key=c.p[0],m=await q(c,"SELECT * FROM media WHERE key=?",key).first();if(!m)return J({error:"Not found"},404);
  if(!["avatar","post"].includes(m.scope)){const u=need(c);let ok=m.scope==="public"||m.owner_id===u.id||(m.scope==="support"&&u.role==="admin");
    if(m.scope==="private")ok=!!await q(c,"SELECT 1 FROM private_conversation_participants WHERE conversation_id=? AND user_id=?",m.conv_id,u.id).first();
    if(!ok)return J({error:"Not found"},404)}
  const R2=bucket(c.env),h=await R2.head(key);if(!h)return J({error:"Not found"},404);
  const base={"Content-Type":h.httpMetadata?.contentType||"image/jpeg","Cache-Control":"public, max-age=86400","X-Content-Type-Options":"nosniff","Accept-Ranges":"bytes"};
  const rg=/^bytes=(\d*)-(\d*)$/.exec(c.req.headers.get("Range")||"");
  if(rg&&(rg[1]||rg[2])){let a=rg[1]?+rg[1]:Math.max(0,h.size-+rg[2]),e=rg[1]&&rg[2]?Math.min(+rg[2],h.size-1):h.size-1;
    if(a>e||a>=h.size)return new Response(null,{status:416,headers:{"Content-Range":`bytes */${h.size}`}});
    const o=await R2.get(key,{range:{offset:a,length:e-a+1}});return new Response(o.body,{status:206,headers:{...base,"Content-Range":`bytes ${a}-${e}/${h.size}`,"Content-Length":String(e-a+1)}})}
  const o=await R2.get(key);return new Response(o.body,{headers:{...base,"Content-Length":String(h.size)}})});

// ---------- public community chat ----------
const PMSG="SELECT m.id,m.body,m.media_key,m.created_at,u.id uid,u.name,u.username,u.avatar_key FROM public_chat_messages m JOIN users u ON u.id=m.sender_id";
const shape=r=>({id:r.id,body:r.body||"",media:mediaUrl(r.media_key),t:r.created_at,from:{id:r.uid,name:r.name,user:r.username,avatar:mediaUrl(r.avatar_key)}});
route("GET","/chat/state",async c=>{
  const u=need(c),r=await q(c,"SELECT s.is_locked,s.locked_at,s.reason,m.name FROM chat_room_settings s LEFT JOIN users m ON m.id=s.locked_by WHERE s.id=1").first();
  const pu=await q(c,"SELECT COUNT(*) n FROM public_chat_messages WHERE sender_id<>?1 AND created_at>=?2 AND id>COALESCE((SELECT last_read_id FROM message_read_status WHERE user_id=?1 AND scope='public'),0)",u.id,staff(u)?0:u.created_at).first();
  const out={room:{locked:!!r.is_locked,by:r.name||"",at:r.locked_at||0,reason:r.reason||""},pubUnread:pu.n,privUnread:await privUnread(c,u.id)};
  if(staff(u))out.logs=(await q(c,"SELECT l.action,l.reason,l.created_at t,m.name by FROM chat_moderation_logs l JOIN users m ON m.id=l.moderator_id ORDER BY l.id DESC LIMIT 20").all()).results;
  return J(out)});
route("GET","/chat/unread",async c=>{const u=need(c);return J({private:await privUnread(c,u.id)})});
route("GET","/chat/public",async c=>{const u=need(c);
  const rs=(await q(c,PMSG+" WHERE m.sender_id NOT IN (SELECT target_id FROM user_relations WHERE user_id=?1 AND kind IN ('block','mute')) AND m.created_at>=?2 ORDER BY m.id DESC LIMIT 60",u.id,staff(u)?0:u.created_at).all()).results;
  return J({messages:rs.reverse().map(shape)})});
route("POST","/chat/public",async c=>{
  const u=need(c),b=await body(c.req),t=str(b.body,1000),mk=str(b.media,120);
  if(!t&&!mk)return J({error:"Write a message first"},400);
  const room=await q(c,"SELECT is_locked FROM chat_room_settings WHERE id=1").first();
  if(room.is_locked&&!staff(u))return J({error:"Chat is locked. Only Admin and Chairman can send messages right now."},423); // enforced here, not in the browser
  if(mk&&!await ownMedia(c,mk,u.id,"public"))return J({error:"Invalid attachment"},400);
  const r=await q(c,"INSERT INTO public_chat_messages(sender_id,body,media_key,created_at) VALUES(?,?,?,?)",u.id,t,mk||null,now()).run();
  const msg=shape(await q(c,PMSG+" WHERE m.id=?",r.meta.last_row_id).first());await emit(c.env,{t:"pub",msg});return J({message:msg})});
route("POST","/chat/public/read",async c=>{const u=need(c);
  await q(c,"INSERT INTO message_read_status(user_id,scope,last_read_id) VALUES(?1,'public',(SELECT COALESCE(MAX(id),0) FROM public_chat_messages)) ON CONFLICT(user_id,scope) DO UPDATE SET last_read_id=excluded.last_read_id",u.id).run();return J({ok:true})});
route("POST","/chat/room",async c=>{
  const u=need(c);if(!staff(u))return J({error:"Not allowed"},403);
  const b=await body(c.req),lock=b.locked?1:0,why=str(b.reason,200);
  await c.env.DB.batch([q(c,"UPDATE chat_room_settings SET is_locked=?,locked_by=?,locked_at=?,reason=? WHERE id=1",lock,u.id,now(),why),
    q(c,"INSERT INTO chat_moderation_logs(action,moderator_id,reason,created_at) VALUES(?,?,?,?)",lock?"lock":"unlock",u.id,why,now())]);
  const room={locked:!!lock,by:u.name,at:now(),reason:why};await emit(c.env,{t:"room",room});return J({room})});

// ---------- private chats (only the two participants; admins and the chairman get no access) ----------
route("GET","/chat/conversations",async c=>{const u=need(c);
  const rs=(await q(c,`SELECT c.id,o.id oid,o.name,o.username,o.avatar_key,
    (SELECT body FROM private_messages WHERE conversation_id=c.id ORDER BY id DESC LIMIT 1) lb,
    (SELECT media_key IS NOT NULL FROM private_messages WHERE conversation_id=c.id ORDER BY id DESC LIMIT 1) lm,
    (SELECT created_at FROM private_messages WHERE conversation_id=c.id ORDER BY id DESC LIMIT 1) lt,
    (SELECT COUNT(*) FROM private_messages m WHERE m.conversation_id=c.id AND m.sender_id<>?1 AND m.id>p.last_read_id) unread,
    EXISTS(SELECT 1 FROM user_relations WHERE kind='block' AND user_id=?1 AND target_id=o.id) ib,
    EXISTS(SELECT 1 FROM user_relations WHERE kind='block' AND user_id=o.id AND target_id=?1) tb
    FROM private_conversation_participants p JOIN private_conversations c ON c.id=p.conversation_id
    JOIN private_conversation_participants q ON q.conversation_id=c.id AND q.user_id<>?1 JOIN users o ON o.id=q.user_id
    WHERE p.user_id=?1 ORDER BY COALESCE(lt,c.created_at) DESC`,u.id).all()).results;
  return J({conversations:rs.map(r=>({id:r.id,other:{id:r.oid,name:r.name,user:r.username,avatar:mediaUrl(r.avatar_key)},last:r.lt?{body:r.lb||"",media:!!r.lm,t:r.lt}:null,unread:r.unread,iBlocked:!!r.ib,theyBlocked:!!r.tb}))})});
route("POST","/chat/conversations",async c=>{
  const u=need(c),b=await body(c.req),t=str(b.userId,60);
  if(t===u.id)return J({error:"You cannot message yourself"},400);
  if(!await q(c,"SELECT 1 FROM users WHERE id=? AND status='active'",t).first())return J({error:"User not found"},404);
  if(await blocked(c,u.id,t))return J({error:"You cannot message this person"},403);
  const key=[u.id,t].sort().join(":");let cv=await q(c,"SELECT id FROM private_conversations WHERE pair_key=?",key).first();
  if(!cv){const r=await q(c,"INSERT INTO private_conversations(pair_key,created_at) VALUES(?,?)",key,now()).run(),id=r.meta.last_row_id;
    await c.env.DB.batch([q(c,"INSERT INTO private_conversation_participants(conversation_id,user_id,created_at) VALUES(?,?,?)",id,u.id,now()),q(c,"INSERT INTO private_conversation_participants(conversation_id,user_id,created_at) VALUES(?,?,?)",id,t,now())]);cv={id}}
  return J({id:cv.id})});
const PRIV="SELECT m.id,m.body,m.media_key,m.created_at,u.id uid,u.name,u.username,u.avatar_key FROM private_messages m JOIN users u ON u.id=m.sender_id";
route("GET","/chat/conversations/(\\d+)/messages",async c=>{need(c);await part(c,+c.p[0]);
  const rs=(await q(c,PRIV+" WHERE m.conversation_id=? ORDER BY m.id DESC LIMIT 100",+c.p[0]).all()).results;const o=await q(c,"SELECT last_read_id n FROM private_conversation_participants WHERE conversation_id=? AND user_id<>?",+c.p[0],c.u.id).first();return J({messages:rs.reverse().map(shape),otherRead:o?o.n:0})});
route("POST","/chat/conversations/(\\d+)/messages",async c=>{
  const u=need(c),cv=+c.p[0];await part(c,cv);
  const b=await body(c.req),t=str(b.body,1000),mk=str(b.media,120);
  if(!t&&!mk)return J({error:"Write a message first"},400);
  const o=await q(c,"SELECT user_id FROM private_conversation_participants WHERE conversation_id=? AND user_id<>?",cv,u.id).first();
  if(await blocked(c,u.id,o.user_id))return J({error:"You cannot send messages in this chat"},403);
  if(mk&&!await ownMedia(c,mk,u.id,"private",cv))return J({error:"Invalid attachment"},400);
  const r=await q(c,"INSERT INTO private_messages(conversation_id,sender_id,body,media_key,created_at) VALUES(?,?,?,?,?)",cv,u.id,t,mk||null,now()).run();
  await q(c,"UPDATE private_conversation_participants SET last_read_id=? WHERE conversation_id=? AND user_id=?",r.meta.last_row_id,cv,u.id).run(); // your own messages are never unread
  const msg=shape(await q(c,PRIV+" WHERE m.id=?",r.meta.last_row_id).first());await emit(c.env,{t:"priv",conv:cv,msg},[u.id,o.user_id]);return J({message:msg})});
route("POST","/chat/conversations/(\\d+)/read",async c=>{const u=need(c),cv=+c.p[0];await part(c,cv);
  await q(c,"UPDATE private_conversation_participants SET last_read_id=(SELECT COALESCE(MAX(id),0) FROM private_messages WHERE conversation_id=?1) WHERE conversation_id=?1 AND user_id=?2",cv,u.id).run();
  const o=await q(c,"SELECT user_id FROM private_conversation_participants WHERE conversation_id=? AND user_id<>?",cv,u.id).first(),mine=await q(c,"SELECT last_read_id n FROM private_conversation_participants WHERE conversation_id=? AND user_id=?",cv,u.id).first();
  if(o)await emit(c.env,{t:"read",conv:cv,upTo:mine.n},[o.user_id]);
  return J({privUnread:await privUnread(c,u.id)})});
route("POST","/chat/block",async c=>{
  const u=need(c),b=await body(c.req),t=str(b.userId,60);if(t===u.id)return J({error:"Invalid request"},400);
  if(b.blocked)await q(c,"INSERT OR IGNORE INTO user_relations(user_id,target_id,kind,created_at) VALUES(?,?,'block',?)",u.id,t,now()).run();
  else await q(c,"DELETE FROM user_relations WHERE user_id=? AND target_id=? AND kind='block'",u.id,t).run();
  return J({ok:true})});
route("POST","/chat/report",async c=>{
  const u=need(c),b=await body(c.req),sc=b.scope==="public"?"public":"private",mid=+b.messageId,why=str(b.reason,300);
  const row=sc==="public"?await q(c,"SELECT sender_id,body FROM public_chat_messages WHERE id=?",mid).first()
    :await q(c,"SELECT m.sender_id,m.body FROM private_messages m JOIN private_conversation_participants p ON p.conversation_id=m.conversation_id AND p.user_id=? WHERE m.id=?",u.id,mid).first();
  if(!row||row.sender_id===u.id)return J({error:"Message not found"},404);
  await q(c,"INSERT INTO chat_reports(reporter_id,reported_user_id,scope,message_id,body,reason,created_at) VALUES(?,?,?,?,?,?,?)",u.id,row.sender_id,sc,mid,row.body,why,now()).run();return J({ok:true})});
route("GET","/admin/chat-reports",async c=>{const u=need(c);if(u.role!=="admin")return J({error:"Not allowed"},403); // only the reported message is shared, never the whole chat
  return J({reports:(await q(c,"SELECT id,scope,reported_user_id,body,reason,status,created_at t FROM chat_reports ORDER BY id DESC LIMIT 100").all()).results})});

// ---------- Help & Support: user <-> Admin only, deleted 24 hours after creation ----------
route("GET","/support",async c=>{const u=need(c);
  return J({messages:(await q(c,"SELECT id,is_admin_reply,body,media_key,created_at t FROM support_messages WHERE user_id=? AND created_at>? ORDER BY id",u.id,now()-864e5).all()).results.map(m=>({...m,media:mediaUrl(m.media_key)}))})});
route("POST","/support",async c=>{const u=need(c),b=await body(c.req),t=str(b.body,1000),mk=str(b.media,120);if(!t&&!mk)return J({error:"Write a message first"},400);
  if(mk&&!await ownMedia(c,mk,u.id,"support"))return J({error:"Invalid attachment"},400);
  await q(c,"INSERT INTO support_messages(user_id,sender_id,is_admin_reply,body,media_key,created_at) VALUES(?,?,0,?,?,?)",u.id,u.id,t,mk||null,now()).run();return J({ok:true})});
route("GET","/admin/support",async c=>{const u=need(c);if(u.role!=="admin")return J({error:"Not allowed"},403); // the Chairman is excluded on purpose
  return J({messages:(await q(c,"SELECT s.id,s.user_id,u.name,s.is_admin_reply,s.body,s.media_key,s.created_at t FROM support_messages s JOIN users u ON u.id=s.user_id WHERE s.created_at>? ORDER BY s.id",now()-864e5).all()).results.map(m=>({...m,media:mediaUrl(m.media_key)}))})});
route("POST","/admin/support/([^/]+)",async c=>{const u=need(c);if(u.role!=="admin")return J({error:"Not allowed"},403);
  const b=await body(c.req),t=str(b.body,1000);if(!t)return J({error:"Write a reply first"},400);
  await q(c,"INSERT INTO support_messages(user_id,sender_id,is_admin_reply,body,created_at) VALUES(?,?,1,?,?)",c.p[0],u.id,t,now()).run();return J({ok:true})});
async function cleanup(env){ // run by the cron trigger every minute: permanent deletion of rows and pictures
  const rs=(await env.DB.prepare("SELECT id,media_key FROM support_messages WHERE created_at<? LIMIT 200").bind(now()-864e5).all()).results;
  for(const r of rs){if(r.media_key){await bucket(env).delete(r.media_key);await env.DB.prepare("DELETE FROM media WHERE key=?").bind(r.media_key).run()}
    await env.DB.prepare("DELETE FROM support_messages WHERE id=?").bind(r.id).run()}
  const ss=(await env.DB.prepare("SELECT id,media_key FROM stories WHERE created_at<? LIMIT 100").bind(now()-864e5).all()).results;
  for(const s of ss){await bucket(env).delete(s.media_key);await env.DB.prepare("DELETE FROM media WHERE key=?").bind(s.media_key).run();await env.DB.prepare("DELETE FROM stories WHERE id=?").bind(s.id).run()}
  const oa=(await env.DB.prepare("SELECT key FROM media WHERE kind='audio' AND created_at<? AND key NOT IN (SELECT audio_key FROM sounds WHERE audio_key IS NOT NULL) LIMIT 50").bind(now()-864e5).all()).results; // audio uploaded but never saved as a sound
  for(const o of oa){await bucket(env).delete(o.key);await env.DB.prepare("DELETE FROM media WHERE key=?").bind(o.key).run()}
  const om=(await env.DB.prepare("SELECT key FROM media WHERE market=1 AND created_at<? AND key NOT IN (SELECT media_key FROM marketplace_listing_media) LIMIT 100").bind(now()-864e5).all()).results; // photos uploaded but never saved in a listing
  for(const o of om){await bucket(env).delete(o.key);await env.DB.prepare("DELETE FROM media WHERE key=?").bind(o.key).run()}
  await env.DB.prepare("DELETE FROM sessions WHERE expires_at<?").bind(now()).run()}

// ---------- Safana Marketplace ----------
// Products and services. Buyers and sellers talk directly (no payments). Every rule is enforced here, not in the browser.
const MCOND=["New","Used","N/A"],MCUR=["NGN","USD","EUR","GBP"],MDEL=["pickup","delivery","both"],MCON=["chat","phone","both"];
const MBAD=/\b(cocaine|heroin|methamphetamine|marijuana|cannabis|firearms?|pistols?|rifles?|ak-?47|ammunition|explosives?|counterfeit|fake (id|passport|certificate)s?|stolen)\b/i;
const MSUBS={"Electronics":["Computers and Laptops","TVs and Audio","Cameras","Other Electronics"],"Phones and Accessories":["Mobile Phones","Phone Accessories","Tablets"],"Fashion":["Men's Fashion","Women's Fashion","Jewellery and Watches"],"Home and Furniture":["Furniture","Kitchen","Appliances"],"Vehicles":["Cars","Motorcycles","Spare Parts"],"Food and Groceries":["Fresh Produce","Packaged Food","Drinks"],"Real Estate":["For Sale","For Rent","Land"],"Education":["Books","Courses and Lessons"],"Services":["Repairs","Transport","Tutoring","Cleaning","Other Services"],"Agriculture":["Crops","Livestock","Farm Equipment"]};
const MTOP=["Electronics","Phones and Accessories","Fashion","Clothing","Shoes and Bags","Home and Furniture","Vehicles","Food and Groceries","Beauty and Personal Care","Real Estate","Education","Services","Agriculture","Other"];
async function mkSchema(env){
  const D=env.DB,r=s=>D.prepare(s);
  await D.batch([
    r("CREATE TABLE IF NOT EXISTS app_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL)"),
    r("CREATE TABLE IF NOT EXISTS marketplace_categories(id INTEGER PRIMARY KEY AUTOINCREMENT,parent_id INTEGER REFERENCES marketplace_categories(id) ON DELETE CASCADE,name TEXT NOT NULL,position INTEGER NOT NULL DEFAULT 0,is_active INTEGER NOT NULL DEFAULT 1,created_at INTEGER NOT NULL)"),
    r("CREATE INDEX IF NOT EXISTS idx_mcat_parent ON marketplace_categories(parent_id,position)"),
    r("CREATE TABLE IF NOT EXISTS marketplace_listings(id INTEGER PRIMARY KEY AUTOINCREMENT,seller_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,title TEXT NOT NULL,description TEXT,category_id INTEGER REFERENCES marketplace_categories(id),subcategory_id INTEGER REFERENCES marketplace_categories(id),cond TEXT,brand TEXT,model TEXT,price REAL,currency TEXT NOT NULL DEFAULT 'NGN',negotiable INTEGER NOT NULL DEFAULT 0,original_price REAL,country TEXT,state TEXT,city TEXT,area TEXT,delivery TEXT,contact TEXT NOT NULL DEFAULT 'chat',status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','pending','active','sold','rejected','removed')),featured INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,published_at INTEGER)"),
    r("CREATE INDEX IF NOT EXISTS idx_ml_status ON marketplace_listings(status,published_at DESC)"),
    r("CREATE INDEX IF NOT EXISTS idx_ml_seller ON marketplace_listings(seller_id,updated_at DESC)"),
    r("CREATE INDEX IF NOT EXISTS idx_ml_cat ON marketplace_listings(category_id,status)"),
    r("CREATE TABLE IF NOT EXISTS marketplace_listing_media(id INTEGER PRIMARY KEY AUTOINCREMENT,listing_id INTEGER NOT NULL REFERENCES marketplace_listings(id) ON DELETE CASCADE,media_key TEXT NOT NULL,kind TEXT NOT NULL,position INTEGER NOT NULL DEFAULT 0,is_main INTEGER NOT NULL DEFAULT 0)"),
    r("CREATE INDEX IF NOT EXISTS idx_mlm_listing ON marketplace_listing_media(listing_id,position)"),
    r("CREATE TABLE IF NOT EXISTS marketplace_favorites(listing_id INTEGER NOT NULL REFERENCES marketplace_listings(id) ON DELETE CASCADE,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,created_at INTEGER NOT NULL,PRIMARY KEY(listing_id,user_id))"),
    r("CREATE INDEX IF NOT EXISTS idx_mfav_user ON marketplace_favorites(user_id,created_at DESC)"),
    r("CREATE TABLE IF NOT EXISTS marketplace_inquiries(id INTEGER PRIMARY KEY AUTOINCREMENT,listing_id INTEGER NOT NULL REFERENCES marketplace_listings(id) ON DELETE CASCADE,buyer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,message TEXT NOT NULL,created_at INTEGER NOT NULL)"),
    r("CREATE INDEX IF NOT EXISTS idx_minq_listing ON marketplace_inquiries(listing_id,created_at DESC)"),
    r("CREATE INDEX IF NOT EXISTS idx_minq_buyer ON marketplace_inquiries(buyer_id,created_at DESC)"),
    r("CREATE TABLE IF NOT EXISTS marketplace_reports(id INTEGER PRIMARY KEY AUTOINCREMENT,listing_id INTEGER NOT NULL REFERENCES marketplace_listings(id) ON DELETE CASCADE,reporter_id TEXT REFERENCES users(id) ON DELETE SET NULL,reason TEXT,resolved INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL)"),
    r("CREATE INDEX IF NOT EXISTS idx_mrep_open ON marketplace_reports(resolved,created_at DESC)"),
    r("CREATE TABLE IF NOT EXISTS marketplace_views(listing_id INTEGER NOT NULL REFERENCES marketplace_listings(id) ON DELETE CASCADE,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,created_at INTEGER NOT NULL,PRIMARY KEY(listing_id,user_id))")]);
  if(!(await r("SELECT COUNT(*) n FROM marketplace_categories").first()).n){ // starting categories; the Admin can add, rename, disable or delete them
    await D.batch(MTOP.map((n,i)=>r("INSERT INTO marketplace_categories(parent_id,name,position,is_active,created_at) VALUES(NULL,?,?,1,?)").bind(n,i,now())));
    const st=[];for(const[p,l]of Object.entries(MSUBS))l.forEach((n,i)=>st.push(r("INSERT INTO marketplace_categories(parent_id,name,position,is_active,created_at) SELECT id,?,?,1,? FROM marketplace_categories WHERE name=? AND parent_id IS NULL").bind(n,i,now(),p)));
    await D.batch(st)}}
const mkRate=async(c,sql,max,...b)=>{if((await q(c,sql,...b).first()).n>=max)throw J({error:"You are doing this too fast. Please try again later."},429)};
const mkMod=async c=>((await q(c,"SELECT value FROM app_settings WHERE key='market_moderation'").first())||{}).value==="1";
const mkNum=v=>{if(v===""||v==null)return null;const n=Number(v);return Number.isFinite(n)&&n>=0&&n<=1e12?Math.round(n*100)/100:NaN};
const POP="((SELECT COUNT(*) FROM marketplace_favorites f WHERE f.listing_id=l.id)*3+(SELECT COUNT(*) FROM marketplace_views v WHERE v.listing_id=l.id)+(SELECT COUNT(*) FROM marketplace_inquiries i WHERE i.listing_id=l.id)*5)";
const MKL="l.id,l.seller_id,l.title,l.price,l.currency,l.negotiable,l.original_price,l.cond,l.state,l.city,l.area,l.status,l.featured,l.created_at,l.published_at,(SELECT media_key FROM marketplace_listing_media m WHERE m.listing_id=l.id AND m.kind='image' ORDER BY m.is_main DESC,m.position,m.id LIMIT 1) img,(SELECT COUNT(*) FROM marketplace_favorites f WHERE f.listing_id=l.id) fc,EXISTS(SELECT 1 FROM marketplace_favorites f WHERE f.listing_id=l.id AND f.user_id=?1) isf,u.name sname,u.username suser,u.avatar_key sav";
const MKJ="FROM marketplace_listings l JOIN users u ON u.id=l.seller_id";
const MKV="l.status='active' AND u.status='active' AND l.seller_id NOT IN (SELECT target_id FROM user_relations WHERE user_id=?1 AND kind='block') AND l.seller_id NOT IN (SELECT user_id FROM user_relations WHERE target_id=?1 AND kind='block')"; // ?1 is always the viewer
const lcard=r=>({id:r.id,title:r.title,price:r.price,cur:r.currency,neg:!!r.negotiable,orig:r.original_price,cond:r.cond||"",state:r.state||"",city:r.city||"",area:r.area||"",status:r.status,featured:!!r.featured,t:r.published_at||r.created_at,img:mediaUrl(r.img),favs:r.fc,fav:!!r.isf,seller:{id:r.seller_id,name:r.sname,user:r.suser,avatar:mediaUrl(r.sav)}});
async function mkDrop(c,id){for(const k of(await q(c,"SELECT media_key k FROM marketplace_listing_media WHERE listing_id=?",id).all()).results){await bucket(c.env).delete(k.k);await q(c,"DELETE FROM media WHERE key=?",k.k).run()}await q(c,"DELETE FROM marketplace_listings WHERE id=?",id).run()}
const mkTell=(c,to,text,id)=>q(c,"INSERT INTO notifications(user_id,kind,message,ref,created_at) VALUES(?,?,?,?,?)",to,"market",text,"market:"+id,now()).run().then(()=>emit(c.env,{t:"note"},[to]));

route("GET","/market/categories",async c=>{need(c);
  const rs=(await q(c,"SELECT id,parent_id,name FROM marketplace_categories WHERE is_active=1 ORDER BY position,id").all()).results;
  return J({moderation:await mkMod(c),categories:rs.filter(x=>!x.parent_id).map(x=>({id:x.id,name:x.name,subs:rs.filter(y=>y.parent_id===x.id).map(y=>({id:y.id,name:y.name}))}))})});

route("GET","/market/listings",async c=>{
  const u=need(c),p=c.url.searchParams,pg=Math.min(200,Math.max(0,Math.floor(+p.get("page")||0))),lim=12,b=[u.id],add=v=>"?"+b.push(v),w=[MKV],view=p.get("view")||"recent";
  const s=str(p.get("q"),60).toLowerCase().replace(/[%_]/g,"");if(s){const n=add("%"+s+"%");w.push(`(LOWER(l.title) LIKE ${n} OR LOWER(l.description) LIKE ${n} OR LOWER(COALESCE(l.brand,'')) LIKE ${n})`)}
  const cat=Math.floor(+p.get("cat"))||0,sub=Math.floor(+p.get("sub"))||0;if(sub)w.push("l.subcategory_id="+add(sub));else if(cat)w.push("l.category_id="+add(cat));
  for(const[k,col]of[["state","l.state"],["city","l.city"]]){const v=str(p.get(k),60).toLowerCase();if(v)w.push(`LOWER(${col})=${add(v)}`)}
  if(p.get("min")&&Number.isFinite(+p.get("min")))w.push("l.price>="+add(+p.get("min")));
  if(p.get("max")&&Number.isFinite(+p.get("max")))w.push("l.price<="+add(+p.get("max")));
  if(MCOND.includes(p.get("cond")))w.push("l.cond="+add(p.get("cond")));
  if(view==="featured")w.push("l.featured=1");
  else if(view==="services")w.push("l.category_id IN (SELECT id FROM marketplace_categories WHERE LOWER(name)='services')");
  else if(view==="nearby"){ // matches the place written in the viewer's profile
    const parts=[...new Set(String(u.location||"").toLowerCase().split(/[,;]/).map(x=>x.trim()).filter(x=>x.length>1))].slice(0,4);
    if(!parts.length)return J({listings:[],more:false,hint:"Add your location in Edit Profile to see products near you."});
    w.push("("+parts.map(x=>{const n=add(x);return `LOWER(l.city)=${n} OR LOWER(l.state)=${n} OR LOWER(l.area)=${n}`}).join(" OR ")+")")}
  else if(view==="recommended")w.push("l.seller_id<>?1 AND l.id NOT IN (SELECT listing_id FROM marketplace_favorites WHERE user_id=?1) AND l.category_id IN (SELECT l2.category_id FROM marketplace_favorites f JOIN marketplace_listings l2 ON l2.id=f.listing_id WHERE f.user_id=?1 UNION SELECT l3.category_id FROM marketplace_inquiries i JOIN marketplace_listings l3 ON l3.id=i.listing_id WHERE i.buyer_id=?1)");
  const sk=view==="popular"?"popular":p.get("sort"),order={popular:POP+" DESC,l.id DESC",price_asc:"l.price ASC,l.id DESC",price_desc:"l.price DESC,l.id DESC"}[sk]||"COALESCE(l.published_at,l.created_at) DESC,l.id DESC";
  const rs=(await q(c,`SELECT ${MKL} ${MKJ} WHERE ${w.join(" AND ")} ORDER BY ${order} LIMIT ${lim+1} OFFSET ${pg*lim}`,...b).all()).results;
  return J({listings:rs.slice(0,lim).map(lcard),more:rs.length>lim})});

route("GET","/market/listings/(\\d+)",async c=>{
  const u=need(c),id=+c.p[0],r=await q(c,"SELECT l.*,u.name sname,u.username suser,u.avatar_key sav,u.phone sphone,u.status ustatus,(SELECT name FROM marketplace_categories WHERE id=l.category_id) cname,(SELECT name FROM marketplace_categories WHERE id=l.subcategory_id) subname FROM marketplace_listings l JOIN users u ON u.id=l.seller_id WHERE l.id=?",id).first();
  if(!r)return J({error:"Listing not found"},404);
  const mine=r.seller_id===u.id,isAdm=u.role==="admin";
  if(!mine&&!isAdm&&(r.status!=="active"||r.ustatus!=="active"||await blocked(c,u.id,r.seller_id)))return J({error:"Listing not found"},404);
  if(r.status==="active"&&!mine)await q(c,"INSERT OR IGNORE INTO marketplace_views(listing_id,user_id,created_at) VALUES(?,?,?)",id,u.id,now()).run(); // one view per person
  const[md,st,rel]=(await c.env.DB.batch([
    q(c,"SELECT media_key,kind,is_main FROM marketplace_listing_media WHERE listing_id=? ORDER BY position,id",id),
    q(c,"SELECT (SELECT COUNT(*) FROM marketplace_views WHERE listing_id=?1) v,(SELECT COUNT(*) FROM marketplace_favorites WHERE listing_id=?1) f,(SELECT COUNT(*) FROM marketplace_inquiries WHERE listing_id=?1) i,EXISTS(SELECT 1 FROM marketplace_favorites WHERE listing_id=?1 AND user_id=?2) mf",id,u.id),
    q(c,`SELECT ${MKL} ${MKJ} WHERE ${MKV} AND l.id<>?2 AND l.category_id IS ?3 ORDER BY l.id DESC LIMIT 6`,u.id,id,r.category_id)])).map(x=>x.results);
  const s=st[0],showPhone=mine||r.contact==="phone"||r.contact==="both"; // the phone number is shared only if the seller allowed it
  return J({listing:{id:r.id,status:r.status,title:r.title,desc:r.description||"",category:r.category_id,subcategory:r.subcategory_id,cname:r.cname||"",subname:r.subname||"",cond:r.cond||"",brand:r.brand||"",model:r.model||"",price:r.price,cur:r.currency,neg:!!r.negotiable,orig:r.original_price,country:r.country||"",state:r.state||"",city:r.city||"",area:r.area||"",delivery:r.delivery||"",contact:r.contact,featured:!!r.featured,t:r.published_at||r.created_at,
    media:md.map(m=>({key:m.media_key,url:mediaUrl(m.media_key),kind:m.kind,main:!!m.is_main})),
    seller:{id:r.seller_id,name:r.sname,user:r.suser,avatar:mediaUrl(r.sav),phone:showPhone?(r.sphone||""):""},
    fav:!!s.mf,favs:s.f,mine,stats:mine||isAdm?{views:s.v,favs:s.f,inq:s.i}:null},related:rel.map(lcard)})});

async function mkSave(c,id){
  const u=need(c),b=await body(c.req),pubd=b.action==="publish",cur=id?await q(c,"SELECT * FROM marketplace_listings WHERE id=?",id).first():null;
  if(id&&(!cur||cur.seller_id!==u.id))return J({error:"Listing not found"},404);
  if(cur&&cur.status==="removed")return J({error:"This listing was removed by the administrator"},403);
  if(cur&&!pubd&&!["draft","rejected"].includes(cur.status))return J({error:"Only drafts can be saved as drafts"},400);
  if(!cur)await mkRate(c,"SELECT COUNT(*) n FROM marketplace_listings WHERE seller_id=? AND created_at>?",15,u.id,now()-36e5);
  const f={title:str(b.title,100),desc:str(b.description,2000),cat:Math.floor(+b.category)||null,sub:Math.floor(+b.subcategory)||null,cond:str(b.condition,5),brand:str(b.brand,60),model:str(b.model,60),price:mkNum(b.price),orig:mkNum(b.original),cur:str(b.currency,3).toUpperCase()||"NGN",neg:b.negotiable?1:0,country:str(b.country,60),state:str(b.state,60),city:str(b.city,60),area:str(b.area,80),del:str(b.delivery,10),con:str(b.contact,10)||"chat"};
  if(Number.isNaN(f.price)||Number.isNaN(f.orig))return J({error:"Enter a valid price"},400);
  if(!f.title)return J({error:"Enter a product name"},400);
  if(!MCUR.includes(f.cur))return J({error:"Unsupported currency"},400);
  if(f.cond&&!MCOND.includes(f.cond))return J({error:"Choose the condition: New or Used"},400);
  if(f.del&&!MDEL.includes(f.del))return J({error:"Choose a delivery option"},400);
  if(!MCON.includes(f.con))return J({error:"Choose a contact method"},400);
  if(f.orig!=null&&f.price!=null&&f.orig<f.price)return J({error:"Original price cannot be lower than the price"},400);
  if(f.cat&&!await q(c,"SELECT 1 FROM marketplace_categories WHERE id=? AND parent_id IS NULL AND is_active=1",f.cat).first())return J({error:"Choose a valid category"},400);
  if(f.sub&&!await q(c,"SELECT 1 FROM marketplace_categories WHERE id=? AND parent_id IS ? AND is_active=1 AND parent_id IS NOT NULL",f.sub,f.cat).first())return J({error:"Choose a valid subcategory"},400);
  const keys=[],kinds={};
  for(const it of(Array.isArray(b.media)?b.media:[]).slice(0,9)){const k=str(it&&it.key,120),m=await q(c,"SELECT kind FROM media WHERE key=? AND owner_id=? AND scope='post' AND market=1 AND NOT EXISTS(SELECT 1 FROM marketplace_listing_media x WHERE x.media_key=media.key AND x.listing_id<>?)",k,u.id,id||0).first();
    if(!m||keys.includes(k))return J({error:"Invalid attachment"},400);keys.push(k);kinds[k]=m.kind}
  const ni=keys.filter(k=>kinds[k]==="image").length;
  if(ni>8)return J({error:"You can add up to 8 photos"},400);if(keys.length-ni>1)return J({error:"Only one video per listing"},400);
  const mk=str(b.main,120),main=keys.includes(mk)&&kinds[mk]==="image"?mk:keys.find(k=>kinds[k]==="image")||null;
  if(pubd){const er=[];
    if(f.title.length<3)er.push("product name (3+ characters)");if(f.desc.length<10)er.push("description (10+ characters)");
    if(!f.cat)er.push("category");else if(!f.sub&&await q(c,"SELECT 1 FROM marketplace_categories WHERE parent_id=? AND is_active=1",f.cat).first())er.push("subcategory");
    if(!f.cond)er.push("condition");if(!(f.price>0))er.push("price");if(!f.state)er.push("state");if(!f.city)er.push("city");if(!f.del)er.push("delivery option");if(!ni)er.push("at least one photo");
    if(er.length)return J({error:"Please complete: "+er.join(", ")},400);
    if(f.con!=="chat"&&!u.phone)return J({error:"Add a phone number to your profile to allow phone contact"},400);
    if(MBAD.test(f.title+" "+f.desc))return J({error:"This listing appears to contain a prohibited item. Read the Marketplace rules."},400)}
  let st;if(!pubd)st="draft";else if(cur&&["active","pending","sold"].includes(cur.status))st=cur.status;else st=(await mkMod(c))?"pending":"active";
  const n=now(),pa=st==="active"?(cur&&cur.published_at)||n:(cur&&cur.published_at)||null,vals=[f.title,f.desc,f.cat,f.sub,f.cond||null,f.brand,f.model,f.price,f.cur,f.neg,f.orig,f.country,f.state,f.city,f.area,f.del||null,f.con,st];
  let lid=id;
  if(cur)await q(c,"UPDATE marketplace_listings SET title=?,description=?,category_id=?,subcategory_id=?,cond=?,brand=?,model=?,price=?,currency=?,negotiable=?,original_price=?,country=?,state=?,city=?,area=?,delivery=?,contact=?,status=?,updated_at=?,published_at=? WHERE id=?",...vals,n,pa,id).run();
  else lid=(await q(c,"INSERT INTO marketplace_listings(title,description,category_id,subcategory_id,cond,brand,model,price,currency,negotiable,original_price,country,state,city,area,delivery,contact,status,seller_id,created_at,updated_at,published_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",...vals,u.id,n,n,pa).run()).meta.last_row_id;
  try{const old=cur?(await q(c,"SELECT media_key FROM marketplace_listing_media WHERE listing_id=?",lid).all()).results.map(x=>x.media_key):[];
    await c.env.DB.batch([q(c,"DELETE FROM marketplace_listing_media WHERE listing_id=?",lid),...keys.map((k,i)=>q(c,"INSERT INTO marketplace_listing_media(listing_id,media_key,kind,position,is_main) VALUES(?,?,?,?,?)",lid,k,kinds[k],i,k===main?1:0))]);
    for(const k of old.filter(k=>!keys.includes(k))){await bucket(c.env).delete(k);await q(c,"DELETE FROM media WHERE key=?",k).run()}}
  catch(e){if(!cur)await q(c,"DELETE FROM marketplace_listings WHERE id=?",lid).run();throw e}
  if(st==="pending"&&(!cur||["draft","rejected"].includes(cur.status))){await q(c,"INSERT INTO notifications(user_id,kind,message,ref,created_at) SELECT id,'market',?,?,? FROM users WHERE role='admin' AND status='active'",`New listing to review: ${f.title.slice(0,50)}`,"market:"+lid,now()).run();await emit(c.env,{t:"note"})}
  return J({id:lid,status:st},cur?200:201)}
route("POST","/market/listings",c=>mkSave(c,0));
route("PUT","/market/listings/(\\d+)",c=>mkSave(c,+c.p[0]));
route("DELETE","/market/listings/(\\d+)",async c=>{const u=need(c),id=+c.p[0],r=await q(c,"SELECT seller_id FROM marketplace_listings WHERE id=?",id).first();
  if(!r)return J({error:"Listing not found"},404);if(r.seller_id!==u.id&&u.role!=="admin")return J({error:"Not allowed"},403);await mkDrop(c,id);return J({ok:true})});
route("POST","/market/listings/(\\d+)/sold",async c=>{const u=need(c),b=await body(c.req),id=+c.p[0],r=await q(c,"SELECT seller_id,status FROM marketplace_listings WHERE id=?",id).first();
  if(!r||r.seller_id!==u.id)return J({error:"Listing not found"},404);
  if(b.sold&&r.status!=="active")return J({error:"Only active listings can be marked as sold"},400);if(!b.sold&&r.status!=="sold")return J({error:"This listing is not marked as sold"},400);
  const to=b.sold?"sold":"active";await q(c,"UPDATE marketplace_listings SET status=?,updated_at=? WHERE id=?",to,now(),id).run();return J({status:to})});
route("POST","/market/listings/(\\d+)/favorite",async c=>{const u=need(c),id=+c.p[0],r=await q(c,`SELECT l.seller_id,l.status ${MKJ} WHERE l.id=? AND u.status='active'`,id).first();
  if(!r||(r.status!=="active"&&r.status!=="sold")||await blocked(c,u.id,r.seller_id))return J({error:"Listing not found"},404);if(r.seller_id===u.id)return J({error:"You cannot save your own listing"},400);
  const has=await q(c,"SELECT 1 FROM marketplace_favorites WHERE listing_id=? AND user_id=?",id,u.id).first();
  if(has)await q(c,"DELETE FROM marketplace_favorites WHERE listing_id=? AND user_id=?",id,u.id).run();else await q(c,"INSERT INTO marketplace_favorites(listing_id,user_id,created_at) VALUES(?,?,?)",id,u.id,now()).run();
  return J({fav:!has,favs:(await q(c,"SELECT COUNT(*) n FROM marketplace_favorites WHERE listing_id=?",id).first()).n})});
route("GET","/market/favorites",async c=>{const u=need(c);
  return J({listings:(await q(c,`SELECT ${MKL} ${MKJ} JOIN marketplace_favorites ff ON ff.listing_id=l.id AND ff.user_id=?1 WHERE l.status IN ('active','sold') AND u.status='active' ORDER BY ff.created_at DESC LIMIT 100`,u.id).all()).results.map(lcard)})});
route("GET","/market/mine",async c=>{const u=need(c);
  return J({listings:(await q(c,`SELECT ${MKL},(SELECT COUNT(*) FROM marketplace_views v WHERE v.listing_id=l.id) vw,(SELECT COUNT(*) FROM marketplace_inquiries i WHERE i.listing_id=l.id) iq ${MKJ} WHERE l.seller_id=?1 ORDER BY l.updated_at DESC,l.id DESC LIMIT 200`,u.id).all()).results.map(r=>({...lcard(r),views:r.vw,inq:r.iq}))})});
route("POST","/market/listings/(\\d+)/inquiry",async c=>{
  const u=need(c),b=await body(c.req),id=+c.p[0],m=str(b.message,500);if(m.length<2)return J({error:"Write a message first"},400);
  const r=await q(c,"SELECT l.seller_id,l.title,l.status,u.status us FROM marketplace_listings l JOIN users u ON u.id=l.seller_id WHERE l.id=?",id).first();
  if(!r||r.status!=="active"||r.us!=="active"||await blocked(c,u.id,r.seller_id))return J({error:"This listing is not available"},404);
  if(r.seller_id===u.id)return J({error:"This is your own listing"},400);
  await mkRate(c,"SELECT COUNT(*) n FROM marketplace_inquiries WHERE buyer_id=? AND created_at>?",20,u.id,now()-36e5);
  await q(c,"INSERT INTO marketplace_inquiries(listing_id,buyer_id,message,created_at) VALUES(?,?,?,?)",id,u.id,m,now()).run();
  await sendDM(c,u,r.seller_id,`🛍️ ${r.title.slice(0,80)}\n${m}`.slice(0,900)); // lands in the seller's private chat
  await note(c,r.seller_id,`${u.name} asked about "${r.title.slice(0,40)}".`,"market:"+id);return J({ok:true,seller:r.seller_id},201)});
route("GET","/market/listings/(\\d+)/inquiries",async c=>{const u=need(c),id=+c.p[0],r=await q(c,"SELECT seller_id,title FROM marketplace_listings WHERE id=?",id).first();
  if(!r||r.seller_id!==u.id)return J({error:"Listing not found"},404);
  return J({title:r.title,inquiries:(await q(c,"SELECT i.id,i.message,i.created_at t,u.id uid,u.name,u.username,u.avatar_key FROM marketplace_inquiries i JOIN users u ON u.id=i.buyer_id WHERE i.listing_id=? ORDER BY i.id DESC LIMIT 100",id).all()).results.map(x=>({id:x.id,message:x.message,t:x.t,buyer:{id:x.uid,name:x.name,user:x.username,avatar:mediaUrl(x.avatar_key)}}))})});
route("POST","/market/listings/(\\d+)/report",async c=>{
  const u=need(c),b=await body(c.req),id=+c.p[0],why=str(b.reason,300),r=await q(c,"SELECT seller_id,title FROM marketplace_listings WHERE id=? AND status IN ('active','sold')",id).first();
  if(!r)return J({error:"Listing not found"},404);if(r.seller_id===u.id)return J({error:"You cannot report your own listing"},400);if(why.length<3)return J({error:"Tell us what is wrong with this listing"},400);
  await mkRate(c,"SELECT COUNT(*) n FROM marketplace_reports WHERE reporter_id=? AND created_at>?",10,u.id,now()-36e5);
  if(!await q(c,"SELECT 1 FROM marketplace_reports WHERE listing_id=? AND reporter_id=? AND resolved=0",id,u.id).first()){
    await q(c,"INSERT INTO marketplace_reports(listing_id,reporter_id,reason,created_at) VALUES(?,?,?,?)",id,u.id,why,now()).run();
    await q(c,"INSERT INTO notifications(user_id,kind,message,ref,created_at) SELECT id,'market',?,?,? FROM users WHERE role='admin' AND status='active'",`Marketplace report: ${r.title.slice(0,50)}`,"market:"+id,now()).run();await emit(c.env,{t:"note"})}
  return J({ok:true})});

route("GET","/market/seller/([^/]+)",async c=>{const u=need(c),id=c.p[0]; // a person's active listings, shown on their profile
  if(await blocked(c,u.id,id))return J({listings:[]});
  return J({listings:(await q(c,`SELECT ${MKL} ${MKJ} WHERE ${MKV} AND l.seller_id=?2 ORDER BY COALESCE(l.published_at,l.created_at) DESC LIMIT 40`,u.id,id).all()).results.map(lcard)})});
// ---- Marketplace administration (Admin only) ----
route("GET","/admin/market",async c=>{adm(c);const p=c.url.searchParams,st=p.get("status")||"",b=["%"+str(p.get("q"),60).toLowerCase().replace(/[%_]/g,"")+"%"],w=["l.status<>'draft'","(LOWER(l.title) LIKE ?1 OR LOWER(u.name) LIKE ?1 OR u.username LIKE ?1)"];
  if(["pending","active","sold","removed","rejected"].includes(st)){b.push(st);w.push("l.status=?"+b.length)}
  const[ls,rp,ct]=(await c.env.DB.batch([
    q(c,`SELECT l.id,l.title,l.price,l.currency,l.status,l.featured,l.created_at,u.name sname,u.username suser,(SELECT COUNT(*) FROM marketplace_reports r WHERE r.listing_id=l.id AND r.resolved=0) rc ${MKJ} WHERE ${w.join(" AND ")} ORDER BY (l.status='pending') DESC,rc DESC,l.id DESC LIMIT 100`,...b),
    q(c,"SELECT r.id,r.listing_id,r.reason,r.created_at t,l.title,l.status,ru.name rname FROM marketplace_reports r JOIN marketplace_listings l ON l.id=r.listing_id LEFT JOIN users ru ON ru.id=r.reporter_id WHERE r.resolved=0 ORDER BY r.id DESC LIMIT 100"),
    q(c,"SELECT id,parent_id,name,is_active FROM marketplace_categories ORDER BY position,id")])).map(x=>x.results);
  return J({listings:ls,reports:rp,cats:ct,moderation:await mkMod(c)})});
route("POST","/admin/market/listings/(\\d+)/action",async c=>{adm(c);const b=await body(c.req),id=+c.p[0],a=str(b.action,12),r=await q(c,"SELECT seller_id,title,status FROM marketplace_listings WHERE id=?",id).first();if(!r)return J({error:"Listing not found"},404);
  if(a==="feature"||a==="unfeature"){await q(c,"UPDATE marketplace_listings SET featured=? WHERE id=?",a==="feature"?1:0,id).run();return J({ok:true})}
  const T={approve:["active","approved"],reject:["rejected","not approved"],remove:["removed","removed by the administrator"],restore:["active","restored"]}[a];if(!T)return J({error:"Invalid action"},400);
  if((a==="approve"||a==="reject")&&r.status!=="pending")return J({error:"This listing is not waiting for review"},400);
  if(a==="restore"&&!["removed","rejected"].includes(r.status))return J({error:"Nothing to restore"},400);
  await q(c,"UPDATE marketplace_listings SET status=?,updated_at=?,published_at=CASE WHEN ?1='active' THEN COALESCE(published_at,?2) ELSE published_at END,featured=CASE WHEN ?1='active' THEN featured ELSE 0 END WHERE id=?3",T[0],now(),id).run();
  if(a==="remove")await q(c,"UPDATE marketplace_reports SET resolved=1 WHERE listing_id=?",id).run();
  await mkTell(c,r.seller_id,`Your listing "${r.title.slice(0,40)}" was ${T[1]}.`,id);return J({ok:true})});
route("POST","/admin/market/reports/(\\d+)/resolve",async c=>{adm(c);const b=await body(c.req),r=await q(c,"SELECT r.listing_id,l.seller_id,l.title FROM marketplace_reports r JOIN marketplace_listings l ON l.id=r.listing_id WHERE r.id=?",+c.p[0]).first();if(!r)return J({error:"Report not found"},404);
  if(b.action==="remove"){await q(c,"UPDATE marketplace_listings SET status='removed',featured=0,updated_at=? WHERE id=?",now(),r.listing_id).run();await q(c,"UPDATE marketplace_reports SET resolved=1 WHERE listing_id=?",r.listing_id).run();await mkTell(c,r.seller_id,`Your listing "${r.title.slice(0,40)}" was removed by the administrator.`,r.listing_id)}
  else await q(c,"UPDATE marketplace_reports SET resolved=1 WHERE id=?",+c.p[0]).run();return J({ok:true})});
route("POST","/admin/market/categories",async c=>{adm(c);const b=await body(c.req),n=str(b.name,60),par=Math.floor(+b.parent)||null;if(n.length<2)return J({error:"Enter a category name"},400);
  if(par&&!await q(c,"SELECT 1 FROM marketplace_categories WHERE id=? AND parent_id IS NULL",par).first())return J({error:"Parent category not found"},400);
  if(await q(c,"SELECT 1 FROM marketplace_categories WHERE LOWER(name)=LOWER(?) AND parent_id IS ?",n,par).first())return J({error:"That name already exists here"},409);
  await q(c,"INSERT INTO marketplace_categories(parent_id,name,position,is_active,created_at) VALUES(?,?,COALESCE((SELECT MAX(position)+1 FROM marketplace_categories WHERE parent_id IS ?),0),1,?)",par,n,par,now()).run();return J({ok:true},201)});
route("PATCH","/admin/market/categories/(\\d+)",async c=>{adm(c);const b=await body(c.req),id=+c.p[0];if(!await q(c,"SELECT 1 FROM marketplace_categories WHERE id=?",id).first())return J({error:"Not found"},404);
  if(b.name!==undefined){const n=str(b.name,60);if(n.length<2)return J({error:"Enter a category name"},400);await q(c,"UPDATE marketplace_categories SET name=? WHERE id=?",n,id).run()}
  if(b.active!==undefined)await q(c,"UPDATE marketplace_categories SET is_active=? WHERE id=? OR parent_id=?",b.active?1:0,id,id).run();return J({ok:true})});
route("DELETE","/admin/market/categories/(\\d+)",async c=>{adm(c);const id=+c.p[0];
  if(await q(c,"SELECT 1 FROM marketplace_listings WHERE category_id=?1 OR subcategory_id=?1 OR category_id IN (SELECT id FROM marketplace_categories WHERE parent_id=?1) OR subcategory_id IN (SELECT id FROM marketplace_categories WHERE parent_id=?1)",id).first())return J({error:"Listings use this category. Disable it instead."},409);
  await q(c,"DELETE FROM marketplace_categories WHERE id=? OR parent_id=?",id,id).run();return J({ok:true})});
route("POST","/admin/market/settings",async c=>{adm(c);const b=await body(c.req);
  await q(c,"INSERT INTO app_settings(key,value) VALUES('market_moderation',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",b.moderation?"1":"0").run();return J({moderation:!!b.moderation})});

// ---------- Discover and the Hashtag Library ----------
// Everything shown in Discover is calculated from real activity. The Admin decides which hashtags, posts and creators are officially promoted.
const TAGRE=/#([\p{L}\p{N}_]{2,40})/gu,TAGOK=/^[\p{L}\p{N}_]{2,40}$/u;
const tagsOf=t=>[...new Set([...String(t||"").matchAll(TAGRE)].map(m=>m[1].toLowerCase()))].slice(0,10);
const normTag=s=>String(s||"").trim().replace(/^#+/,"").toLowerCase();
const DSDEF={days:7,minUnique:2,minAuthors:3,reportLimit:2,sections:{posts:1,hashtags:1,creators:1,videos:1,featured:1,topics:1,sounds:1,groups:1}};
const dsCfg=async c=>{const r=await q(c,"SELECT value FROM app_settings WHERE key='discover_cfg'").first();let v={};try{v=JSON.parse((r&&r.value)||"{}")}catch(e){}return{...DSDEF,...v,sections:{...DSDEF.sections,...(v.sections||{})}}};
const tagPost=async(c,id,text)=>{const t=tagsOf(text);if(t.length)await c.env.DB.batch(t.map(x=>q(c,"INSERT OR IGNORE INTO post_tags(post_id,tag) VALUES(?,?)",id,x)))};
const dsLog=(c,action,details)=>q(c,"INSERT INTO activity_logs(actor_id,action,details,created_at) VALUES(?,?,?,?)",c.u.id,action,String(details||"").slice(0,300),now()).run();
const dsAnnounce=async(c,msg,ref,kind="hashtag")=>{await q(c,"INSERT INTO notifications(user_id,kind,message,ref,created_at) SELECT id,?,?,?,? FROM users WHERE status='active' AND id<>?",kind,msg,ref,now(),c.u.id).run();await emit(c.env,{t:"note"})};
async function dsSchema(env){
  const D=env.DB,r=s=>D.prepare(s);
  await D.batch([
    r("CREATE TABLE IF NOT EXISTS hashtag_categories(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL,position INTEGER NOT NULL DEFAULT 0,is_active INTEGER NOT NULL DEFAULT 1,created_at INTEGER NOT NULL)"),
    r("CREATE TABLE IF NOT EXISTS hashtags(id INTEGER PRIMARY KEY AUTOINCREMENT,tag TEXT NOT NULL UNIQUE,category_id INTEGER REFERENCES hashtag_categories(id) ON DELETE SET NULL,description TEXT,is_active INTEGER NOT NULL DEFAULT 1,is_featured INTEGER NOT NULL DEFAULT 0,in_trending INTEGER NOT NULL DEFAULT 0,position INTEGER NOT NULL DEFAULT 0,promo_start INTEGER,promo_end INTEGER,created_by TEXT REFERENCES users(id) ON DELETE SET NULL,created_at INTEGER NOT NULL)"),
    r("CREATE INDEX IF NOT EXISTS idx_hashtags_trend ON hashtags(in_trending,position)"),
    r("CREATE TABLE IF NOT EXISTS post_tags(post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,tag TEXT NOT NULL,PRIMARY KEY(post_id,tag))"),
    r("CREATE INDEX IF NOT EXISTS idx_post_tags_tag ON post_tags(tag,post_id)"),
    r("CREATE TABLE IF NOT EXISTS featured_items(id INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT NOT NULL CHECK(kind IN ('post','creator')),ref TEXT NOT NULL,position INTEGER NOT NULL DEFAULT 0,starts_at INTEGER,ends_at INTEGER,created_at INTEGER NOT NULL,UNIQUE(kind,ref))")]);
  if(!(await r("SELECT COUNT(*) n FROM hashtag_categories").first()).n)await D.batch(["Education","Business","Technology","Entertainment","News","Sports","Community","Lifestyle"].map((n,i)=>r("INSERT INTO hashtag_categories(name,position,is_active,created_at) VALUES(?,?,1,?)").bind(n,i,now())));
  if(!(await r("SELECT 1 FROM app_settings WHERE key='post_tags_done'").first())){ // one-time: index the hashtags of posts that already exist
    const st=[];for(const p of(await r("SELECT id,body FROM posts").all()).results)for(const t of tagsOf(p.body))st.push(r("INSERT OR IGNORE INTO post_tags(post_id,tag) VALUES(?,?)").bind(p.id,t));
    for(let i=0;i<st.length;i+=50)await D.batch(st.slice(i,i+50));await r("INSERT INTO app_settings(key,value) VALUES('post_tags_done','1')").run()}}

/* Ranking: fair and hard to cheat. Only distinct people count (the author never counts), comments must have real text,
   a post needs several different people engaging, reported posts are left out, and older posts fade. */
async function dsRank(c,u,cfg,o={}){
  const cut=now()-cfg.days*864e5,w=["p.created_at>?3",VIS,"(SELECT COUNT(*) FROM reports r WHERE r.post_id=p.id AND r.resolved=0)<?4"],b=[0,u.id,cut,cfg.reportLimit];
  if(o.video)w.push("EXISTS(SELECT 1 FROM post_media m WHERE m.post_id=p.id AND m.kind='video')");
  if(o.topic){b.push(o.topic);w.push("EXISTS(SELECT 1 FROM post_tags t JOIN hashtags h ON h.tag=t.tag AND h.is_active=1 WHERE t.post_id=p.id AND h.category_id=?"+b.length+")")}
  const rows=(await q(c,`${PSEL} WHERE ${w.join(" AND ")} ORDER BY p.id DESC LIMIT 400`,...b).all()).results;if(!rows.length)return[];
  const j=J2(rows.map(r=>r.id)),IN="post_id IN (SELECT value FROM json_each(?1))";
  const[lk,cm,sh,vw]=(await c.env.DB.batch([q(c,`SELECT post_id,user_id u FROM likes WHERE ${IN} AND created_at>?2`,j,cut),q(c,`SELECT post_id,author_id u FROM comments WHERE ${IN} AND created_at>?2 AND length(body)>=3`,j,cut),q(c,`SELECT post_id,user_id u FROM post_shares WHERE ${IN} AND created_at>?2`,j,cut),q(c,`SELECT post_id,user_id u FROM post_views WHERE ${IN} AND created_at>?2`,j,cut)])).map(x=>x.results);
  const grp=a=>{const m={};for(const x of a)(m[x.post_id]||(m[x.post_id]=new Set())).add(x.u);return m},L=grp(lk),C=grp(cm),Sh=grp(sh),V=grp(vw);
  return rows.map(r=>{const ex=s=>[...(s||[])].filter(x=>x!==r.author_id),l=ex(L[r.id]),cmt=ex(C[r.id]),s=ex(Sh[r.id]),v=ex(V[r.id]),uniq=new Set([...l,...cmt,...s]).size;
    return{id:r.id,uniq,score:(l.length+cmt.length*3+s.length*4+v.length*.2)/(1+(now()-r.created_at)/864e5),l:l.length,c:cmt.length,s:s.length,v:v.length}})
    .filter(x=>x.uniq>=cfg.minUnique).sort((a,b)=>b.score-a.score||b.id-a.id).slice(0,o.limit||10)}
const dsWin=(a)=>`(${a}starts_at IS NULL OR ${a}starts_at<=?1) AND (${a}ends_at IS NULL OR ${a}ends_at>=?1)`;

route("GET","/hashtags/library",async c=>{need(c);
  const[cs,ts]=(await c.env.DB.batch([q(c,"SELECT id,name FROM hashtag_categories WHERE is_active=1 ORDER BY position,id"),q(c,"SELECT tag,description d,category_id cat,is_featured f FROM hashtags WHERE is_active=1 ORDER BY is_featured DESC,position,tag LIMIT 500")])).map(x=>x.results);
  return J({categories:cs,tags:ts.map(x=>({tag:x.tag,desc:x.d||"",cat:x.cat,featured:!!x.f}))})});

route("GET","/discover",async c=>{
  const u=need(c),cfg=await dsCfg(c),n=now(),s=cfg.sections,topic=Math.floor(+c.url.searchParams.get("topic"))||0,out={sections:s};
  const[cats,off]=(await c.env.DB.batch([
    q(c,"SELECT c.id,c.name,(SELECT COUNT(*) FROM hashtags h WHERE h.category_id=c.id AND h.is_active=1) n FROM hashtag_categories c WHERE c.is_active=1 ORDER BY c.position,c.id"),
    q(c,`SELECT h.tag,h.description d,h.is_featured f,h.category_id cat,(SELECT COUNT(*) FROM post_tags t WHERE t.tag=h.tag) posts FROM hashtags h WHERE h.is_active=1 AND h.in_trending=1 AND (h.promo_start IS NULL OR h.promo_start<=?1) AND (h.promo_end IS NULL OR h.promo_end>=?1)${topic?" AND h.category_id=?2":""} ORDER BY h.position,h.id LIMIT 20`,...(topic?[n,topic]:[n]))])).map(x=>x.results);
  out.topics=s.topics?cats:[];
  out.hashtags={official:s.hashtags?off.map(x=>({tag:x.tag,desc:x.d||"",featured:!!x.f,posts:x.posts})):[],rising:[]};
  if(s.hashtags&&!topic)out.hashtags.rising=(await q(c,`SELECT t.tag,COUNT(*) posts,COUNT(DISTINCT p.author_id) authors FROM post_tags t JOIN posts p ON p.id=t.post_id JOIN users a ON a.id=p.author_id WHERE p.created_at>?1 AND a.status='active' AND t.tag NOT IN (SELECT tag FROM hashtags WHERE is_active=0 OR in_trending=1) GROUP BY t.tag HAVING authors>=?2 AND posts>=?2 ORDER BY authors DESC,posts DESC LIMIT 8`,n-cfg.days*864e5,cfg.minAuthors).all()).results;
  const sec={};
  if(s.posts)sec.trending=await dsRank(c,u,cfg,{topic,limit:8});
  if(s.videos)sec.videos=await dsRank(c,u,cfg,{video:true,topic,limit:8});
  if(s.featured&&!topic)sec.featured=(await q(c,`SELECT ref FROM featured_items WHERE kind='post' AND ${dsWin("")} ORDER BY position,id LIMIT 10`,n).all()).results.map(x=>+x.ref);
  const all=[...new Set([...(sec.trending||[]).map(x=>x.id),...(sec.videos||[]).map(x=>x.id),...(sec.featured||[])])];
  const shaped=all.length?await shapePosts(c,(await q(c,`${PSEL} WHERE p.id IN (SELECT value FROM json_each(?1)) AND ${VIS}`,J2(all),u.id).all()).results):{posts:[],users:{}},have=new Set(shaped.posts.map(p=>p.id));
  const keep=a=>(a||[]).filter(x=>have.has(x.id));
  out.trending=keep(sec.trending).map(x=>({id:x.id,likes:x.l,comments:x.c,shares:x.s}));out.videos=keep(sec.videos).map(x=>({id:x.id,likes:x.l,comments:x.c}));out.featured=(sec.featured||[]).filter(i=>have.has(i));out.data=shaped;
  out.sounds=s.sounds&&!topic?await sxTrending(c,u,cfg):{official:[],rising:[]};
  out.groups=s.groups&&!topic?await grPopular(c,u,cfg):{featured:[],popular:[]};
  out.creators=[];
  if(s.creators&&!topic){
    const fc=(await q(c,`SELECT ref FROM featured_items WHERE kind='creator' AND ${dsWin("")} ORDER BY position,id LIMIT 10`,n).all()).results.map(x=>x.ref);
    const org=(await q(c,`SELECT a.id,(SELECT COUNT(*) FROM (SELECT l.user_id x FROM likes l JOIN posts p ON p.id=l.post_id WHERE p.author_id=a.id AND l.created_at>?1 AND l.user_id<>a.id UNION SELECT cm.author_id FROM comments cm JOIN posts p ON p.id=cm.post_id WHERE p.author_id=a.id AND cm.created_at>?1 AND cm.author_id<>a.id AND length(cm.body)>=3)) eng,(SELECT COUNT(*) FROM follows f WHERE f.following_id=a.id AND f.created_at>?1) nf FROM users a WHERE a.status='active' AND a.id<>?2 AND EXISTS(SELECT 1 FROM posts p WHERE p.author_id=a.id AND p.created_at>?1) AND a.id NOT IN (SELECT target_id FROM user_relations WHERE user_id=?2 AND kind IN ('block','mute')) AND a.id NOT IN (SELECT user_id FROM user_relations WHERE target_id=?2 AND kind='block')`,n-30*864e5,u.id).all()).results.map(x=>({id:x.id,s:x.eng+2*x.nf})).filter(x=>x.s>=cfg.minUnique).sort((a,b)=>b.s-a.s).slice(0,10);
    const ids=[...new Set([...fc,...org.map(x=>x.id)])].filter(x=>x!==u.id).slice(0,14),us=await usersByIds(c,ids);
    out.creators=ids.map(id=>({user:us[id],featured:fc.includes(id)})).filter(x=>x.user&&x.user.status==="active")}
  return J(out)});

route("GET","/discover/search",async c=>{
  const u=need(c),p=c.url.searchParams,raw=str(p.get("q"),60).trim(),type=p.get("type")||"all",sort=p.get("sort")||"relevance",topic=Math.floor(+p.get("topic"))||0,cfg=await dsCfg(c);
  if(raw.length<2)return J({posts:[],users:{},tags:[],people:[],groups:[]});
  const s=raw.toLowerCase().replace(/^#/,"").replace(/[%_]/g,""),like="%"+s+"%",out={posts:[],users:{},tags:[],people:[],groups:[]};
  if(type==="all"||type==="posts"){
    const w=[VIS,"(p.body LIKE ?3 OR EXISTS(SELECT 1 FROM post_tags t WHERE t.post_id=p.id AND t.tag=?5))","(SELECT COUNT(*) FROM reports r WHERE r.post_id=p.id AND r.resolved=0)<?4"],b=[0,u.id,like,cfg.reportLimit,s];
    if(topic){b.push(topic);w.push("EXISTS(SELECT 1 FROM post_tags t JOIN hashtags h ON h.tag=t.tag AND h.is_active=1 WHERE t.post_id=p.id AND h.category_id=?"+b.length+")")}
    const ord=sort==="popular"?"(SELECT COUNT(DISTINCT user_id) FROM likes l WHERE l.post_id=p.id AND l.user_id<>p.author_id)+(SELECT COUNT(DISTINCT author_id) FROM comments x WHERE x.post_id=p.id AND x.author_id<>p.author_id)*3 DESC,p.id DESC":sort==="recent"?"p.id DESC":"(EXISTS(SELECT 1 FROM post_tags t WHERE t.post_id=p.id AND t.tag=?5)) DESC,p.id DESC";
    const d=await shapePosts(c,(await q(c,`${PSEL} WHERE ${w.join(" AND ")} ORDER BY ${ord} LIMIT 20`,...b).all()).results);out.posts=d.posts;out.users={...out.users,...d.users}}
  if(type==="all"||type==="tags")out.tags=(await q(c,"SELECT t.tag,COUNT(*) posts,(SELECT 1 FROM hashtags h WHERE h.tag=t.tag AND h.is_active=1) official FROM post_tags t WHERE t.tag LIKE ?1 AND t.tag NOT IN (SELECT tag FROM hashtags WHERE is_active=0) GROUP BY t.tag UNION SELECT h.tag,(SELECT COUNT(*) FROM post_tags x WHERE x.tag=h.tag),1 FROM hashtags h WHERE h.is_active=1 AND h.tag LIKE ?1 ORDER BY 2 DESC LIMIT 15",like).all()).results.filter((x,i,a)=>a.findIndex(y=>y.tag===x.tag)===i).map(x=>({tag:x.tag,posts:x.posts,official:!!x.official}));
  if(type==="all"||type==="people"){const r=(await q(c,`SELECT ${UC} FROM users u WHERE u.status='active' AND u.id<>?2 AND (LOWER(u.name) LIKE ?1 OR u.username LIKE ?1) AND u.id NOT IN (SELECT target_id FROM user_relations WHERE user_id=?2 AND kind IN ('block','mute')) AND u.id NOT IN (SELECT user_id FROM user_relations WHERE target_id=?2 AND kind='block') ORDER BY fc DESC LIMIT 10`,like,u.id).all()).results;out.people=r.map(uo)}
  if(type==="all"||type==="groups")out.groups=(await q(c,`SELECT ${GSEL} FROM groups g WHERE g.status='active' AND LOWER(g.name) LIKE ?2 AND NOT EXISTS(SELECT 1 FROM group_members x WHERE x.group_id=g.id AND x.user_id=?1 AND x.status='blocked') ORDER BY mc DESC LIMIT 8`,u.id,like).all()).results.map(g=>gOut(g));
  return J(out)});

route("GET","/discover/tag/([^/]+)",async c=>{
  const u=need(c),tag=normTag(decodeURIComponent(c.p[0]));if(!TAGOK.test(tag))return J({error:"Not found"},404);
  const lib=await q(c,"SELECT h.*,(SELECT name FROM hashtag_categories WHERE id=h.category_id) cname FROM hashtags h WHERE tag=?",tag).first();
  if(lib&&!lib.is_active)return J({error:"This hashtag is not available"},404);
  const cfg=await dsCfg(c),pop=c.url.searchParams.get("sort")==="popular",ord=pop?"(SELECT COUNT(DISTINCT user_id) FROM likes l WHERE l.post_id=p.id AND l.user_id<>p.author_id)+(SELECT COUNT(DISTINCT author_id) FROM comments x WHERE x.post_id=p.id AND x.author_id<>p.author_id)*3 DESC,p.id DESC":"p.id DESC";
  const d=await shapePosts(c,(await q(c,`${PSEL} JOIN post_tags t ON t.post_id=p.id AND t.tag=?3 WHERE ${VIS} AND (SELECT COUNT(*) FROM reports r WHERE r.post_id=p.id AND r.resolved=0)<?4 ORDER BY ${ord} LIMIT 30`,0,u.id,tag,cfg.reportLimit).all()).results);
  return J({tag,official:!!lib,featured:!!(lib&&lib.is_featured),desc:lib?lib.description||"":"",category:lib?lib.cname||"":"",count:(await q(c,"SELECT COUNT(*) n FROM post_tags WHERE tag=?",tag).first()).n,...d})});

// ---- Hashtag Library and Discover management (Admin only) ----
const mkTime=v=>{if(v===""||v==null)return null;const n=Number(v);return Number.isFinite(n)&&n>0?Math.floor(n):NaN};
route("GET","/admin/hashtags",async c=>{adm(c);const s="%"+str(c.url.searchParams.get("q"),40).toLowerCase().replace(/^#/,"").replace(/[%_]/g,"")+"%";
  const[cats,tags]=(await c.env.DB.batch([q(c,"SELECT id,name,position,is_active a,(SELECT COUNT(*) FROM hashtags h WHERE h.category_id=hashtag_categories.id) n FROM hashtag_categories ORDER BY position,id"),
    q(c,"SELECT h.id,h.tag,h.description d,h.category_id cat,h.is_active a,h.is_featured f,h.in_trending t,h.position pos,h.promo_start ps,h.promo_end pe,(SELECT COUNT(*) FROM post_tags x WHERE x.tag=h.tag) posts,(SELECT COUNT(DISTINCT p.author_id) FROM post_tags x JOIN posts p ON p.id=x.post_id WHERE x.tag=h.tag) authors FROM hashtags h WHERE h.tag LIKE ?1 ORDER BY h.in_trending DESC,h.position,h.tag LIMIT 300",s)])).map(x=>x.results);
  return J({categories:cats.map(x=>({id:x.id,name:x.name,active:!!x.a,count:x.n})),tags:tags.map(x=>({id:x.id,tag:x.tag,desc:x.d||"",cat:x.cat,active:!!x.a,featured:!!x.f,trending:!!x.t,pos:x.pos,promoStart:x.ps,promoEnd:x.pe,posts:x.posts,authors:x.authors}))})});
route("POST","/admin/hashtags",async c=>{adm(c);const b=await body(c.req),tag=normTag(b.tag);
  if(!TAGOK.test(tag))return J({error:"Use 2 to 40 letters, numbers or _ (no spaces)"},400);
  if(await q(c,"SELECT 1 FROM hashtags WHERE tag=?",tag).first())return J({error:"That hashtag is already in the library"},409);
  const cat=Math.floor(+b.categoryId)||null,ps=mkTime(b.promoStart),pe=mkTime(b.promoEnd);if(Number.isNaN(ps)||Number.isNaN(pe))return J({error:"Invalid date"},400);
  if(cat&&!await q(c,"SELECT 1 FROM hashtag_categories WHERE id=?",cat).first())return J({error:"Category not found"},400);
  await q(c,"INSERT INTO hashtags(tag,category_id,description,is_active,is_featured,in_trending,position,promo_start,promo_end,created_by,created_at) VALUES(?,?,?,?,?,?,COALESCE((SELECT MAX(position)+1 FROM hashtags),0),?,?,?,?)",tag,cat,str(b.description,200),b.active===false?0:1,b.featured?1:0,b.trending?1:0,ps,pe,c.u.id,now()).run();
  if(b.notify&&(b.featured||b.trending)&&b.active!==false)await dsAnnounce(c,`New ${b.featured?"featured":"trending"} hashtag: #${tag}`,"tag:"+tag);
  await dsLog(c,"hashtag.add","#"+tag);return J({ok:true},201)});
route("PATCH","/admin/hashtags/(\\d+)",async c=>{adm(c);const b=await body(c.req),id=+c.p[0],h=await q(c,"SELECT * FROM hashtags WHERE id=?",id).first();if(!h)return J({error:"Not found"},404);
  const s=[],v=[],set=(k,x)=>{s.push(k+"=?");v.push(x)};
  if(b.description!==undefined)set("description",str(b.description,200));
  if(b.categoryId!==undefined){const cat=Math.floor(+b.categoryId)||null;if(cat&&!await q(c,"SELECT 1 FROM hashtag_categories WHERE id=?",cat).first())return J({error:"Category not found"},400);set("category_id",cat)}
  if(b.active!==undefined)set("is_active",b.active?1:0);if(b.featured!==undefined)set("is_featured",b.featured?1:0);if(b.trending!==undefined)set("in_trending",b.trending?1:0);
  for(const[k,col]of[["promoStart","promo_start"],["promoEnd","promo_end"]])if(b[k]!==undefined){const t=mkTime(b[k]);if(Number.isNaN(t))return J({error:"Invalid date"},400);set(col,t)}
  if(s.length)await q(c,`UPDATE hashtags SET ${s.join(",")} WHERE id=?`,...v,id).run();
  const now_f=b.featured!==undefined?!!b.featured:!!h.is_featured,now_t=b.trending!==undefined?!!b.trending:!!h.in_trending,act=b.active!==undefined?!!b.active:!!h.is_active;
  if(b.notify&&act&&((now_f&&!h.is_featured)||(now_t&&!h.in_trending)))await dsAnnounce(c,`New ${now_f&&!h.is_featured?"featured":"trending"} hashtag: #${h.tag}`,"tag:"+h.tag);
  await dsLog(c,"hashtag.edit","#"+h.tag);return J({ok:true})});
route("POST","/admin/hashtags/order",async c=>{adm(c);const b=await body(c.req),ids=(Array.isArray(b.ids)?b.ids:[]).slice(0,200).map(x=>Math.floor(+x)).filter(x=>x>0);
  if(ids.length)await c.env.DB.batch(ids.map((id,i)=>q(c,"UPDATE hashtags SET position=? WHERE id=?",i,id)));await dsLog(c,"hashtag.order",ids.length+" tags");return J({ok:true})});
route("DELETE","/admin/hashtags/(\\d+)",async c=>{adm(c);const h=await q(c,"SELECT tag FROM hashtags WHERE id=?",+c.p[0]).first();if(!h)return J({error:"Not found"},404);
  await q(c,"DELETE FROM hashtags WHERE id=?",+c.p[0]).run();await dsLog(c,"hashtag.delete","#"+h.tag);return J({ok:true})});
route("POST","/admin/hashtags/(\\d+)/announce",async c=>{adm(c);const h=await q(c,"SELECT tag,is_active a,is_featured f FROM hashtags WHERE id=?",+c.p[0]).first();if(!h)return J({error:"Not found"},404);if(!h.a)return J({error:"Turn the hashtag on before announcing it"},400);
  await dsAnnounce(c,`${h.f?"Featured":"Trending"} hashtag: #${h.tag}`,"tag:"+h.tag);await dsLog(c,"hashtag.announce","#"+h.tag);return J({ok:true})});
route("GET","/admin/hashtags/(\\d+)/posts",async c=>{adm(c);const h=await q(c,"SELECT tag FROM hashtags WHERE id=?",+c.p[0]).first();if(!h)return J({error:"Not found"},404);
  return J({tag:h.tag,posts:(await q(c,"SELECT p.id,substr(p.body,1,140) body,p.created_at t,u.name,u.username FROM post_tags x JOIN posts p ON p.id=x.post_id JOIN users u ON u.id=p.author_id WHERE x.tag=? ORDER BY p.id DESC LIMIT 20",h.tag).all()).results})});
route("POST","/admin/hashtag-categories",async c=>{adm(c);const b=await body(c.req),n=str(b.name,40);if(n.length<2)return J({error:"Enter a category name"},400);
  if(await q(c,"SELECT 1 FROM hashtag_categories WHERE LOWER(name)=LOWER(?)",n).first())return J({error:"That category already exists"},409);
  await q(c,"INSERT INTO hashtag_categories(name,position,is_active,created_at) VALUES(?,COALESCE((SELECT MAX(position)+1 FROM hashtag_categories),0),1,?)",n,now()).run();await dsLog(c,"hashtag.category.add",n);return J({ok:true},201)});
route("PATCH","/admin/hashtag-categories/(\\d+)",async c=>{adm(c);const b=await body(c.req),id=+c.p[0];if(!await q(c,"SELECT 1 FROM hashtag_categories WHERE id=?",id).first())return J({error:"Not found"},404);
  if(b.name!==undefined){const n=str(b.name,40);if(n.length<2)return J({error:"Enter a category name"},400);await q(c,"UPDATE hashtag_categories SET name=? WHERE id=?",n,id).run()}
  if(b.active!==undefined)await q(c,"UPDATE hashtag_categories SET is_active=? WHERE id=?",b.active?1:0,id).run();await dsLog(c,"hashtag.category.edit","#"+id);return J({ok:true})});
route("DELETE","/admin/hashtag-categories/(\\d+)",async c=>{adm(c);await q(c,"DELETE FROM hashtag_categories WHERE id=?",+c.p[0]).run();await dsLog(c,"hashtag.category.delete","#"+c.p[0]);return J({ok:true})});

route("GET","/admin/discover",async c=>{adm(c);
  const fi=(await q(c,"SELECT f.id,f.kind,f.ref,f.starts_at ss,f.ends_at ee,(CASE f.kind WHEN 'post' THEN (SELECT substr(body,1,80) FROM posts WHERE id=CAST(f.ref AS INTEGER)) ELSE (SELECT name FROM users WHERE id=f.ref) END) label FROM featured_items f ORDER BY f.kind,f.position,f.id").all()).results;
  return J({cfg:await dsCfg(c),featured:fi.map(x=>({id:x.id,kind:x.kind,ref:x.ref,label:x.label||"(removed)",startsAt:x.ss,endsAt:x.ee}))})});
route("GET","/admin/discover/find",async c=>{adm(c);const p=c.url.searchParams,s="%"+str(p.get("q"),60).toLowerCase().replace(/[%_]/g,"")+"%";
  if(p.get("kind")==="creator")return J({items:(await q(c,"SELECT id,name,username FROM users WHERE status='active' AND (LOWER(name) LIKE ?1 OR username LIKE ?1) ORDER BY name LIMIT 10",s).all()).results.map(x=>({ref:x.id,label:x.name+" (@"+x.username+")"}))});
  return J({items:(await q(c,"SELECT p.id,substr(p.body,1,70) b,u.name FROM posts p JOIN users u ON u.id=p.author_id WHERE LOWER(p.body) LIKE ?1 ORDER BY p.id DESC LIMIT 10",s).all()).results.map(x=>({ref:String(x.id),label:`${x.b.trim()||"(picture)"} — ${x.name}`}))})});
route("POST","/admin/discover/featured",async c=>{adm(c);const b=await body(c.req),kind=b.kind==="creator"?"creator":b.kind==="post"?"post":"",ref=str(b.ref,80),ss=mkTime(b.startsAt),ee=mkTime(b.endsAt);
  if(!kind||!ref)return J({error:"Choose what to feature"},400);if(Number.isNaN(ss)||Number.isNaN(ee)||(ss&&ee&&ee<ss))return J({error:"Check the start and end dates"},400);
  if(!await q(c,kind==="post"?"SELECT 1 FROM posts WHERE id=?":"SELECT 1 FROM users WHERE id=? AND status='active'",ref).first())return J({error:"Not found"},404);
  await q(c,"INSERT INTO featured_items(kind,ref,position,starts_at,ends_at,created_at) VALUES(?,?,COALESCE((SELECT MAX(position)+1 FROM featured_items WHERE kind=?),0),?,?,?) ON CONFLICT(kind,ref) DO UPDATE SET starts_at=excluded.starts_at,ends_at=excluded.ends_at",kind,ref,kind,ss,ee,now()).run();
  await dsLog(c,"discover.feature",kind+" "+ref);return J({ok:true},201)});
route("DELETE","/admin/discover/featured/(\\d+)",async c=>{adm(c);await q(c,"DELETE FROM featured_items WHERE id=?",+c.p[0]).run();await dsLog(c,"discover.unfeature","#"+c.p[0]);return J({ok:true})});
route("POST","/admin/discover/config",async c=>{adm(c);const b=await body(c.req),cur=await dsCfg(c),num=(v,lo,hi,d)=>{const n=Math.floor(+v);return Number.isFinite(n)&&n>=lo&&n<=hi?n:d};
  const cfg={days:num(b.days,1,30,cur.days),minUnique:num(b.minUnique,1,20,cur.minUnique),minAuthors:num(b.minAuthors,1,20,cur.minAuthors),reportLimit:num(b.reportLimit,1,20,cur.reportLimit),sections:{...cur.sections}};
  for(const k of Object.keys(DSDEF.sections))if(b.sections&&b.sections[k]!==undefined)cfg.sections[k]=b.sections[k]?1:0;
  await q(c,"INSERT INTO app_settings(key,value) VALUES('discover_cfg',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",JSON.stringify(cfg)).run();await dsLog(c,"discover.config",JSON.stringify(cfg));return J(cfg)});

// ---------- Sound Library and Effects Library ----------
// Sounds are audio files (or links) the Admin has the right to use. A post stores which sound and effect it uses; the app plays the sound in step
// with the video and applies the effect as a picture filter while viewing. The original picture or video is never changed.
const FXP={grayscale:[0,100,0,"%"],sepia:[0,100,0,"%"],saturate:[0,300,100,"%"],contrast:[0,200,100,"%"],brightness:[0,200,100,"%"],hue:[-180,180,0,"deg"],blur:[0,5,0,"px"]};
const fxClean=p=>{const o={};for(const[k,[lo,hi,d]]of Object.entries(FXP)){const n=typeof(p&&p[k])==="number"||/^-?\d+(\.\d+)?$/.test(String(p&&p[k]))?Number(p[k]):NaN;o[k]=Number.isFinite(n)?Math.round(Math.min(hi,Math.max(lo,n))*100)/100:d}return o};
const fxCss=o=>{const a=[];for(const[k,[,,d,u]]of Object.entries(FXP))if(o[k]!==d)a.push((k==="hue"?"hue-rotate":k)+"("+o[k]+u+")");return a.join(" ")||"none"};
const FXSEED=[["Vivid","Color",{saturate:140,contrast:110}],["Warm","Color",{sepia:25,saturate:130,hue:-10}],["Cool","Color",{hue:15,saturate:110,brightness:105}],["Bright","Color",{brightness:120,contrast:105}],["Vintage","Vintage",{sepia:50,contrast:95,brightness:105}],["Fade","Vintage",{contrast:85,brightness:110,saturate:80}],["Black & White","Black & White",{grayscale:100}],["Noir","Black & White",{grayscale:100,contrast:140}],["Dream","Mood",{blur:.6,brightness:110,saturate:120}]];
async function sxSchema(env){
  const D=env.DB,r=s=>D.prepare(s);
  await D.batch([
    r("CREATE TABLE IF NOT EXISTS sound_categories(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL,position INTEGER NOT NULL DEFAULT 0,is_active INTEGER NOT NULL DEFAULT 1,created_at INTEGER NOT NULL)"),
    r("CREATE TABLE IF NOT EXISTS sounds(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL,artist TEXT,category_id INTEGER REFERENCES sound_categories(id) ON DELETE SET NULL,description TEXT,audio_key TEXT,audio_url TEXT,cover_key TEXT,duration INTEGER,source TEXT NOT NULL,license TEXT NOT NULL,license_ok INTEGER NOT NULL DEFAULT 0,is_active INTEGER NOT NULL DEFAULT 1,is_featured INTEGER NOT NULL DEFAULT 0,in_trending INTEGER NOT NULL DEFAULT 0,position INTEGER NOT NULL DEFAULT 0,visibility TEXT NOT NULL DEFAULT 'public' CHECK(visibility IN ('public','hidden')),created_by TEXT REFERENCES users(id) ON DELETE SET NULL,created_at INTEGER NOT NULL)"),
    r("CREATE INDEX IF NOT EXISTS idx_sounds_list ON sounds(is_active,visibility,is_featured)"),
    r("CREATE TABLE IF NOT EXISTS sound_favorites(user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,sound_id INTEGER NOT NULL REFERENCES sounds(id) ON DELETE CASCADE,created_at INTEGER NOT NULL,PRIMARY KEY(user_id,sound_id))"),
    r("CREATE TABLE IF NOT EXISTS effect_categories(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL,position INTEGER NOT NULL DEFAULT 0,is_active INTEGER NOT NULL DEFAULT 1,created_at INTEGER NOT NULL)"),
    r("CREATE TABLE IF NOT EXISTS effects(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL,description TEXT,category_id INTEGER REFERENCES effect_categories(id) ON DELETE SET NULL,params TEXT NOT NULL,css TEXT NOT NULL,is_active INTEGER NOT NULL DEFAULT 1,is_featured INTEGER NOT NULL DEFAULT 0,position INTEGER NOT NULL DEFAULT 0,visibility TEXT NOT NULL DEFAULT 'public' CHECK(visibility IN ('public','hidden')),created_by TEXT REFERENCES users(id) ON DELETE SET NULL,created_at INTEGER NOT NULL)"),
    r("CREATE TABLE IF NOT EXISTS effect_favorites(user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,effect_id INTEGER NOT NULL REFERENCES effects(id) ON DELETE CASCADE,created_at INTEGER NOT NULL,PRIMARY KEY(user_id,effect_id))")]);
  const cols=(await r("PRAGMA table_info(posts)").all()).results.map(x=>x.name);
  for(const[n,t]of[["sound_id","INTEGER"],["sound_mute","INTEGER NOT NULL DEFAULT 0"],["effect_id","INTEGER"]])if(!cols.includes(n))await r(`ALTER TABLE posts ADD COLUMN ${n} ${t}`).run();
  await r("CREATE INDEX IF NOT EXISTS idx_posts_sound ON posts(sound_id)").run();
  if(!(await r("SELECT COUNT(*) n FROM sound_categories").first()).n)await D.batch(["Music","Instrumental","Voice","Sound effects"].map((n,i)=>r("INSERT INTO sound_categories(name,position,is_active,created_at) VALUES(?,?,1,?)").bind(n,i,now())));
  if(!(await r("SELECT COUNT(*) n FROM effect_categories").first()).n){
    await D.batch(["Color","Vintage","Black & White","Mood"].map((n,i)=>r("INSERT INTO effect_categories(name,position,is_active,created_at) VALUES(?,?,1,?)").bind(n,i,now())));
    await D.batch(FXSEED.map(([n,c,p],i)=>{const o=fxClean(p);return r("INSERT INTO effects(name,category_id,params,css,position,created_at) SELECT ?,id,?,?,?,? FROM effect_categories WHERE name=?").bind(n,JSON.stringify(o),fxCss(o),i,now(),c)}))}}
const sniffAudio=h=>{if(h[0]===0x49&&h[1]===0x44&&h[2]===0x33)return"audio/mpeg";if(h[0]===0xFF&&(h[1]&0xE0)===0xE0)return"audio/mpeg";if(h[4]===0x66&&h[5]===0x74&&h[6]===0x79&&h[7]===0x70)return"audio/mp4";if(h[0]===0x4F&&h[1]===0x67&&h[2]===0x67&&h[3]===0x53)return"audio/ogg";if(h[0]===0x52&&h[1]===0x49&&h[2]===0x46&&h[3]===0x46&&h[8]===0x57&&h[9]===0x41&&h[10]===0x56&&h[11]===0x45)return"audio/wav";return""};
const SDSEL="s.id,s.title,s.artist,s.description,s.category_id,(SELECT name FROM sound_categories WHERE id=s.category_id) cname,s.audio_key,s.audio_url,s.cover_key,s.duration,s.source,s.license,s.is_active,s.is_featured,s.in_trending,s.visibility,s.position,(SELECT COUNT(DISTINCT p.author_id) FROM posts p WHERE p.sound_id=s.id) authors,(SELECT COUNT(*) FROM posts p WHERE p.sound_id=s.id) vids,EXISTS(SELECT 1 FROM sound_favorites f WHERE f.sound_id=s.id AND f.user_id=?1) fav";
const sdOut=r=>({id:r.id,title:r.title,artist:r.artist||"",desc:r.description||"",cat:r.category_id,catName:r.cname||"",cover:mediaUrl(r.cover_key),url:r.audio_url||mediaUrl(r.audio_key),duration:r.duration||0,source:r.source,license:r.license,featured:!!r.is_featured,trending:!!r.in_trending,uses:r.authors||0,videos:r.vids||0,saved:!!r.fav});
const fxOut=r=>({id:r.id,name:r.name,desc:r.description||"",cat:r.category_id,catName:r.cname||"",css:r.css,params:JSON.parse(r.params||"{}"),featured:!!r.is_featured,uses:r.authors||0,saved:!!r.fav});
const FXSEL="e.id,e.name,e.description,e.category_id,(SELECT name FROM effect_categories WHERE id=e.category_id) cname,e.params,e.css,e.is_active,e.is_featured,e.position,e.visibility,(SELECT COUNT(DISTINCT p.author_id) FROM posts p WHERE p.effect_id=e.id) authors,EXISTS(SELECT 1 FROM effect_favorites f WHERE f.effect_id=e.id AND f.user_id=?1) fav";
async function sxTrending(c,u,cfg){
  const n=now(),off=(await q(c,`SELECT ${SDSEL} FROM sounds s WHERE s.is_active=1 AND s.visibility='public' AND s.in_trending=1 ORDER BY s.position,s.id LIMIT 12`,u.id).all()).results;
  const ex=new Set(off.map(x=>x.id));
  const ris=(await q(c,`SELECT s.id,COUNT(DISTINCT CASE WHEN p.created_at>?2 THEN p.author_id END) a_now,COUNT(DISTINCT CASE WHEN p.created_at<=?2 AND p.created_at>?3 THEN p.author_id END) a_prev FROM sounds s JOIN posts p ON p.sound_id=s.id JOIN users a ON a.id=p.author_id WHERE s.is_active=1 AND s.visibility='public' AND p.created_at>?3 AND a.status='active' AND (SELECT COUNT(*) FROM reports r WHERE r.post_id=p.id AND r.resolved=0)<?4 GROUP BY s.id HAVING a_now>=?5 ORDER BY a_now DESC,s.id DESC LIMIT 8`,u.id,n-cfg.days*864e5,n-2*cfg.days*864e5,cfg.reportLimit,cfg.minAuthors).all()).results.filter(x=>!ex.has(x.id));
  let rs=[];if(ris.length){const m=Object.fromEntries((await q(c,`SELECT ${SDSEL} FROM sounds s WHERE s.id IN (SELECT value FROM json_each(?2))`,u.id,J2(ris.map(x=>x.id))).all()).results.map(x=>[x.id,x]));rs=ris.map(x=>({...sdOut(m[x.id]),recent:x.a_now,trend:x.a_now-x.a_prev}))}
  return{official:off.map(sdOut),rising:rs}}

route("POST","/admin/sounds/upload",async c=>{const u=adm(c);
  if(+(c.req.headers.get("Content-Length")||0)>7e6)return J({error:"The audio file is too large (6 MB maximum)"},413);
  const f=(await c.req.formData()).get("file");if(!f||typeof f==="string")return J({error:"No file"},400);if(f.size>6e6)return J({error:"The audio file is too large (6 MB maximum)"},413);
  const ct=sniffAudio(new Uint8Array(await f.slice(0,12).arrayBuffer()));if(!ct)return J({error:"Use an MP3, M4A, OGG or WAV audio file"},400);
  const key=`sounds/${crypto.randomUUID()}`;await bucket(c.env).put(key,await f.arrayBuffer(),{httpMetadata:{contentType:ct}});
  await q(c,"INSERT INTO media(key,owner_id,scope,conv_id,kind,created_at,market) VALUES(?,?,'post',NULL,'audio',?,0)",key,u.id,now()).run();return J({key,url:mediaUrl(key)},201)});

route("GET","/sounds",async c=>{const u=need(c),p=c.url.searchParams,pg=Math.min(100,Math.max(0,Math.floor(+p.get("page"))||0)),b=[u.id],w=["s.is_active=1","s.visibility='public'"],view=p.get("view")||"all";
  const s=str(p.get("q"),60).toLowerCase().replace(/[%_]/g,"");if(s){b.push("%"+s+"%");w.push(`(LOWER(s.title) LIKE ?${b.length} OR LOWER(COALESCE(s.artist,'')) LIKE ?${b.length})`)}
  const cat=Math.floor(+p.get("cat"))||0;if(cat){b.push(cat);w.push("s.category_id=?"+b.length)}
  if(view==="featured")w.push("s.is_featured=1");else if(view==="trending")w.push("s.in_trending=1");else if(view==="saved")w.push("EXISTS(SELECT 1 FROM sound_favorites f WHERE f.sound_id=s.id AND f.user_id=?1)");
  const rs=(await q(c,`SELECT ${SDSEL} FROM sounds s WHERE ${w.join(" AND ")} ORDER BY s.is_featured DESC,s.in_trending DESC,authors DESC,s.id DESC LIMIT 31 OFFSET ${pg*30}`,...b).all()).results;
  return J({sounds:rs.slice(0,30).map(sdOut),more:rs.length>30,categories:(await q(c,"SELECT id,name FROM sound_categories WHERE is_active=1 ORDER BY position,id").all()).results})});
route("GET","/sounds/(\\d+)",async c=>{const u=need(c),id=+c.p[0],r=await q(c,`SELECT ${SDSEL} FROM sounds s WHERE s.id=?2 AND s.is_active=1 AND s.visibility='public'`,u.id,id).first();if(!r)return J({error:"Sound not found"},404);
  const cfg=await dsCfg(c),d=await shapePosts(c,(await q(c,`${PSEL} WHERE p.sound_id=?3 AND EXISTS(SELECT 1 FROM post_media m WHERE m.post_id=p.id AND m.kind='video') AND ${VIS} AND (SELECT COUNT(*) FROM reports x WHERE x.post_id=p.id AND x.resolved=0)<?4 ORDER BY p.id DESC LIMIT 24`,0,u.id,id,cfg.reportLimit).all()).results);
  return J({sound:sdOut(r),...d})});
route("POST","/sounds/(\\d+)/favorite",async c=>{const u=need(c),id=+c.p[0];if(!await q(c,"SELECT 1 FROM sounds WHERE id=? AND is_active=1 AND visibility='public'",id).first())return J({error:"Sound not found"},404);
  const has=await q(c,"SELECT 1 FROM sound_favorites WHERE user_id=? AND sound_id=?",u.id,id).first();if(has)await q(c,"DELETE FROM sound_favorites WHERE user_id=? AND sound_id=?",u.id,id).run();else await q(c,"INSERT INTO sound_favorites(user_id,sound_id,created_at) VALUES(?,?,?)",u.id,id,now()).run();return J({saved:!has})});
route("GET","/effects",async c=>{const u=need(c),p=c.url.searchParams,b=[u.id],w=["e.is_active=1","e.visibility='public'"],view=p.get("view")||"all";
  const s=str(p.get("q"),60).toLowerCase().replace(/[%_]/g,"");if(s){b.push("%"+s+"%");w.push("(LOWER(e.name) LIKE ?"+b.length+")")}
  const cat=Math.floor(+p.get("cat"))||0;if(cat){b.push(cat);w.push("e.category_id=?"+b.length)}
  if(view==="featured")w.push("e.is_featured=1");else if(view==="saved")w.push("EXISTS(SELECT 1 FROM effect_favorites f WHERE f.effect_id=e.id AND f.user_id=?1)");
  return J({effects:(await q(c,`SELECT ${FXSEL} FROM effects e WHERE ${w.join(" AND ")} ORDER BY e.is_featured DESC,e.position,e.id LIMIT 100`,...b).all()).results.map(fxOut),categories:(await q(c,"SELECT id,name FROM effect_categories WHERE is_active=1 ORDER BY position,id").all()).results})});
route("POST","/effects/(\\d+)/favorite",async c=>{const u=need(c),id=+c.p[0];if(!await q(c,"SELECT 1 FROM effects WHERE id=? AND is_active=1 AND visibility='public'",id).first())return J({error:"Effect not found"},404);
  const has=await q(c,"SELECT 1 FROM effect_favorites WHERE user_id=? AND effect_id=?",u.id,id).first();if(has)await q(c,"DELETE FROM effect_favorites WHERE user_id=? AND effect_id=?",u.id,id).run();else await q(c,"INSERT INTO effect_favorites(user_id,effect_id,created_at) VALUES(?,?,?)",u.id,id,now()).run();return J({saved:!has})});

// ---- Sound Library management (Admin only) ----
const sdAdmin=r=>({...sdOut(r),active:!!r.is_active,visibility:r.visibility,pos:r.position,license:r.license,source:r.source,external:!!r.audio_url});
async function sdDropFiles(c,r){for(const k of[r.audio_key,r.cover_key].filter(Boolean)){if(!await q(c,"SELECT 1 FROM sounds WHERE (audio_key=?1 OR cover_key=?1) AND id<>?2",k,r.id).first()){await bucket(c.env).delete(k);await q(c,"DELETE FROM media WHERE key=?",k).run()}}}
route("GET","/admin/sounds",async c=>{const u=adm(c),s="%"+str(c.url.searchParams.get("q"),60).toLowerCase().replace(/[%_]/g,"")+"%";
  const[cs,ss]=(await c.env.DB.batch([q(c,"SELECT id,name,is_active a,(SELECT COUNT(*) FROM sounds WHERE category_id=sound_categories.id) n FROM sound_categories ORDER BY position,id"),q(c,`SELECT ${SDSEL} FROM sounds s WHERE LOWER(s.title) LIKE ?2 OR LOWER(COALESCE(s.artist,'')) LIKE ?2 ORDER BY s.in_trending DESC,s.position,s.id DESC LIMIT 200`,u.id,s)])).map(x=>x.results);
  return J({categories:cs.map(x=>({id:x.id,name:x.name,active:!!x.a,count:x.n})),sounds:ss.map(sdAdmin)})});
const sdFields=async(c,b,cur)=>{ // validates the fields shared by create and edit; returns {err} or {set:{column:value}}
  const set={},ck=async k=>k&&await q(c,"SELECT 1 FROM media WHERE key=? AND scope='post'",k).first();
  if(b.title!==undefined){const t=str(b.title,80);if(t.length<2)return{err:"Enter the sound title"};set.title=t}
  if(b.artist!==undefined)set.artist=str(b.artist,80);if(b.description!==undefined)set.description=str(b.description,300);
  if(b.source!==undefined){const t=str(b.source,160);if(t.length<2)return{err:"Say where the audio comes from"};set.source=t}
  if(b.license!==undefined){const t=str(b.license,160);if(t.length<2)return{err:"Write the licence or permission (for example: Owned by Safana Connect)"};set.license=t}
  if(b.categoryId!==undefined){const k=Math.floor(+b.categoryId)||null;if(k&&!await q(c,"SELECT 1 FROM sound_categories WHERE id=?",k).first())return{err:"Category not found"};set.category_id=k}
  if(b.duration!==undefined){const d=Math.floor(+b.duration);set.duration=d>=1&&d<=600?d:null}
  if(b.audioKey!==undefined&&b.audioKey){if(!await q(c,"SELECT 1 FROM media WHERE key=? AND kind='audio'",str(b.audioKey,120)).first())return{err:"Upload the audio file again"};set.audio_key=str(b.audioKey,120);set.audio_url=null}
  if(b.audioUrl!==undefined&&b.audioUrl){const t=str(b.audioUrl,300);if(!/^https:\/\/[^\s"'<>]{4,280}$/.test(t))return{err:"The audio link must start with https://"};set.audio_url=t;set.audio_key=null}
  if(b.coverKey!==undefined){if(b.coverKey&&!await ck(str(b.coverKey,120)))return{err:"Upload the cover picture again"};set.cover_key=b.coverKey?str(b.coverKey,120):null}
  for(const[k,col]of[["active","is_active"],["featured","is_featured"],["trending","in_trending"]])if(b[k]!==undefined)set[col]=b[k]?1:0;
  if(b.visibility!==undefined){if(!["public","hidden"].includes(b.visibility))return{err:"Invalid visibility"};set.visibility=b.visibility}
  return{set}};
route("POST","/admin/sounds",async c=>{const u=adm(c),b=await body(c.req);
  if(!b.licenseOk)return J({error:"Confirm that Safana Connect has the right to use this audio"},400);
  if(!b.audioKey&&!b.audioUrl)return J({error:"Add the audio file or a link to it"},400);
  const r=await sdFields(c,{...b,title:b.title||"",source:b.source||"",license:b.license||""},null);if(r.err)return J({error:r.err},400);const s=r.set;
  const id=(await q(c,"INSERT INTO sounds(title,artist,category_id,description,audio_key,audio_url,cover_key,duration,source,license,license_ok,is_active,is_featured,in_trending,position,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,1,?,?,?,COALESCE((SELECT MAX(position)+1 FROM sounds),0),?,?)",s.title,s.artist||"",s.category_id||null,s.description||"",s.audio_key||null,s.audio_url||null,s.cover_key||null,s.duration||null,s.source,s.license,s.is_active===0?0:1,s.is_featured||0,s.in_trending||0,u.id,now()).run()).meta.last_row_id;
  if(b.notify&&s.is_active!==0&&(s.in_trending||s.is_featured))await dsAnnounce(c,`New ${s.in_trending?"trending":"featured"} sound: ${s.title}`,"sound:"+id,"sound");
  await dsLog(c,"sound.add",s.title);return J({ok:true,id},201)});
route("PATCH","/admin/sounds/(\\d+)",async c=>{adm(c);const b=await body(c.req),id=+c.p[0],cur=await q(c,"SELECT * FROM sounds WHERE id=?",id).first();if(!cur)return J({error:"Not found"},404);
  const r=await sdFields(c,b,cur);if(r.err)return J({error:r.err},400);const s=r.set,k=Object.keys(s);
  if(k.length)await q(c,`UPDATE sounds SET ${k.map(x=>x+"=?").join(",")} WHERE id=?`,...k.map(x=>s[x]),id).run();
  if(s.cover_key!==undefined&&cur.cover_key&&cur.cover_key!==s.cover_key)await sdDropFiles(c,{id,audio_key:null,cover_key:cur.cover_key});
  if(s.audio_key!==undefined&&cur.audio_key&&cur.audio_key!==s.audio_key||s.audio_url&&cur.audio_key)await sdDropFiles(c,{id,audio_key:cur.audio_key,cover_key:null});
  const act=s.is_active!==undefined?!!s.is_active:!!cur.is_active;if(b.notify&&act&&((s.in_trending&&!cur.in_trending)||(s.is_featured&&!cur.is_featured)))await dsAnnounce(c,`New ${s.in_trending?"trending":"featured"} sound: ${s.title||cur.title}`,"sound:"+id,"sound");
  await dsLog(c,"sound.edit",cur.title);return J({ok:true})});
route("POST","/admin/sounds/order",async c=>{adm(c);const b=await body(c.req),ids=(Array.isArray(b.ids)?b.ids:[]).slice(0,200).map(x=>Math.floor(+x)).filter(x=>x>0);
  if(ids.length)await c.env.DB.batch(ids.map((id,i)=>q(c,"UPDATE sounds SET position=? WHERE id=?",i,id)));await dsLog(c,"sound.order",ids.length+" sounds");return J({ok:true})});
route("POST","/admin/sounds/(\\d+)/announce",async c=>{adm(c);const s=await q(c,"SELECT id,title,is_active a,in_trending t FROM sounds WHERE id=?",+c.p[0]).first();if(!s)return J({error:"Not found"},404);if(!s.a)return J({error:"Turn the sound on before announcing it"},400);
  await dsAnnounce(c,`${s.t?"Trending":"New"} sound: ${s.title}`,"sound:"+s.id,"sound");await dsLog(c,"sound.announce",s.title);return J({ok:true})});
route("DELETE","/admin/sounds/(\\d+)",async c=>{adm(c);const s=await q(c,"SELECT * FROM sounds WHERE id=?",+c.p[0]).first();if(!s)return J({error:"Not found"},404);
  await q(c,"UPDATE posts SET sound_id=NULL WHERE sound_id=?",s.id).run();await q(c,"DELETE FROM sounds WHERE id=?",s.id).run();await sdDropFiles(c,s);await dsLog(c,"sound.delete",s.title);return J({ok:true})});
route("GET","/admin/sounds/(\\d+)/posts",async c=>{adm(c);const s=await q(c,"SELECT title FROM sounds WHERE id=?",+c.p[0]).first();if(!s)return J({error:"Not found"},404);
  return J({title:s.title,posts:(await q(c,"SELECT p.id,substr(p.body,1,120) body,p.created_at t,u.name,u.username FROM posts p JOIN users u ON u.id=p.author_id WHERE p.sound_id=? ORDER BY p.id DESC LIMIT 20",+c.p[0]).all()).results})});
for(const[kind,tbl]of[["sound","sound_categories"],["effect","effect_categories"]]){
  route("POST",`/admin/${kind}-categories`,async c=>{adm(c);const b=await body(c.req),n=str(b.name,40);if(n.length<2)return J({error:"Enter a category name"},400);if(await q(c,`SELECT 1 FROM ${tbl} WHERE LOWER(name)=LOWER(?)`,n).first())return J({error:"That category already exists"},409);
    await q(c,`INSERT INTO ${tbl}(name,position,is_active,created_at) VALUES(?,COALESCE((SELECT MAX(position)+1 FROM ${tbl}),0),1,?)`,n,now()).run();await dsLog(c,kind+".category.add",n);return J({ok:true},201)});
  route("PATCH",`/admin/${kind}-categories/(\\d+)`,async c=>{adm(c);const b=await body(c.req),id=+c.p[0];if(!await q(c,`SELECT 1 FROM ${tbl} WHERE id=?`,id).first())return J({error:"Not found"},404);
    if(b.name!==undefined){const n=str(b.name,40);if(n.length<2)return J({error:"Enter a category name"},400);await q(c,`UPDATE ${tbl} SET name=? WHERE id=?`,n,id).run()}if(b.active!==undefined)await q(c,`UPDATE ${tbl} SET is_active=? WHERE id=?`,b.active?1:0,id).run();return J({ok:true})});
  route("DELETE",`/admin/${kind}-categories/(\\d+)`,async c=>{adm(c);await q(c,`DELETE FROM ${tbl} WHERE id=?`,+c.p[0]).run();await dsLog(c,kind+".category.delete","#"+c.p[0]);return J({ok:true})})}

// ---- Effects Library management (Admin only). An effect is a set of picture-filter numbers; the server turns them into safe CSS. ----
const fxAdmin=r=>({...fxOut(r),active:!!r.is_active,visibility:r.visibility,pos:r.position});
route("GET","/admin/effects",async c=>{const u=adm(c);
  const[cs,es]=(await c.env.DB.batch([q(c,"SELECT id,name,is_active a,(SELECT COUNT(*) FROM effects WHERE category_id=effect_categories.id) n FROM effect_categories ORDER BY position,id"),q(c,`SELECT ${FXSEL} FROM effects e ORDER BY e.position,e.id LIMIT 200`,u.id)])).map(x=>x.results);
  return J({categories:cs.map(x=>({id:x.id,name:x.name,active:!!x.a,count:x.n})),effects:es.map(fxAdmin),limits:Object.fromEntries(Object.entries(FXP).map(([k,[lo,hi,d]])=>[k,{min:lo,max:hi,def:d}]))})});
route("POST","/admin/effects",async c=>{const u=adm(c),b=await body(c.req),n=str(b.name,40);if(n.length<2)return J({error:"Enter the effect name"},400);
  const cat=Math.floor(+b.categoryId)||null;if(cat&&!await q(c,"SELECT 1 FROM effect_categories WHERE id=?",cat).first())return J({error:"Category not found"},400);
  const o=fxClean(b.params),css=fxCss(o);if(css==="none")return J({error:"Change at least one slider, or the effect does nothing"},400);
  const id=(await q(c,"INSERT INTO effects(name,description,category_id,params,css,is_active,is_featured,position,created_by,created_at) VALUES(?,?,?,?,?,?,?,COALESCE((SELECT MAX(position)+1 FROM effects),0),?,?)",n,str(b.description,200),cat,JSON.stringify(o),css,b.active===false?0:1,b.featured?1:0,u.id,now()).run()).meta.last_row_id;
  if(b.notify&&b.active!==false)await dsAnnounce(c,`New effect: ${n}`,"effect:"+id,"effect");await dsLog(c,"effect.add",n);return J({ok:true,id},201)});
route("PATCH","/admin/effects/(\\d+)",async c=>{adm(c);const b=await body(c.req),id=+c.p[0],cur=await q(c,"SELECT * FROM effects WHERE id=?",id).first();if(!cur)return J({error:"Not found"},404);const s={};
  if(b.name!==undefined){const n=str(b.name,40);if(n.length<2)return J({error:"Enter the effect name"},400);s.name=n}if(b.description!==undefined)s.description=str(b.description,200);
  if(b.categoryId!==undefined){const k=Math.floor(+b.categoryId)||null;if(k&&!await q(c,"SELECT 1 FROM effect_categories WHERE id=?",k).first())return J({error:"Category not found"},400);s.category_id=k}
  if(b.params!==undefined){const o=fxClean(b.params),css=fxCss(o);if(css==="none")return J({error:"Change at least one slider, or the effect does nothing"},400);s.params=JSON.stringify(o);s.css=css}
  for(const[k,col]of[["active","is_active"],["featured","is_featured"]])if(b[k]!==undefined)s[col]=b[k]?1:0;
  if(b.visibility!==undefined){if(!["public","hidden"].includes(b.visibility))return J({error:"Invalid visibility"},400);s.visibility=b.visibility}
  const k=Object.keys(s);if(k.length)await q(c,`UPDATE effects SET ${k.map(x=>x+"=?").join(",")} WHERE id=?`,...k.map(x=>s[x]),id).run();await dsLog(c,"effect.edit",cur.name);return J({ok:true})});
route("POST","/admin/effects/order",async c=>{adm(c);const b=await body(c.req),ids=(Array.isArray(b.ids)?b.ids:[]).slice(0,200).map(x=>Math.floor(+x)).filter(x=>x>0);
  if(ids.length)await c.env.DB.batch(ids.map((id,i)=>q(c,"UPDATE effects SET position=? WHERE id=?",i,id)));return J({ok:true})});
route("DELETE","/admin/effects/(\\d+)",async c=>{adm(c);const e=await q(c,"SELECT name FROM effects WHERE id=?",+c.p[0]).first();if(!e)return J({error:"Not found"},404);
  await q(c,"UPDATE posts SET effect_id=NULL WHERE effect_id=?",+c.p[0]).run();await q(c,"DELETE FROM effects WHERE id=?",+c.p[0]).run();await dsLog(c,"effect.delete",e.name);return J({ok:true})});

// ---------- Communities and Groups ----------
// A group post is an ordinary post with a group_id. Group posts never appear in the main feed, profiles, search, Discover or hashtag pages;
// they are shown only inside their group, and only to people the group allows (everyone for public groups, members for private groups).
const GSTAFF=["owner","admin","moderator"],GCATS=["Community","Education","Business","Technology","Sports","Religion","Youth","Agriculture","Health","Entertainment","Other"];
const GCFGDEF={allowCreate:1,allowPrivate:1,maxPerUser:5};
const grCfg=async c=>{const r=await q(c,"SELECT value FROM app_settings WHERE key='groups_cfg'").first();let v={};try{v=JSON.parse((r&&r.value)||"{}")}catch(e){}return{...GCFGDEF,...v}};
async function grSchema(env){
  const D=env.DB,r=s=>D.prepare(s);
  await D.batch([
    r("CREATE TABLE IF NOT EXISTS groups(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL,description TEXT,rules TEXT,category TEXT,location TEXT,avatar_key TEXT,cover_key TEXT,privacy TEXT NOT NULL DEFAULT 'public' CHECK(privacy IN ('public','private')),join_mode TEXT NOT NULL DEFAULT 'open' CHECK(join_mode IN ('open','approval')),post_mode TEXT NOT NULL DEFAULT 'direct' CHECK(post_mode IN ('direct','approval')),who_posts TEXT NOT NULL DEFAULT 'members' CHECK(who_posts IN ('members','staff')),status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','suspended')),suspend_reason TEXT,owner_id TEXT NOT NULL REFERENCES users(id),is_featured INTEGER NOT NULL DEFAULT 0,feat_start INTEGER,feat_end INTEGER,created_at INTEGER NOT NULL)"),
    r("CREATE INDEX IF NOT EXISTS idx_groups_list ON groups(status,privacy)"),
    r("CREATE TABLE IF NOT EXISTS group_members(group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('owner','admin','moderator','member')),status TEXT NOT NULL DEFAULT 'member' CHECK(status IN ('member','requested','invited','blocked')),invited_by TEXT,created_at INTEGER NOT NULL,PRIMARY KEY(group_id,user_id))"),
    r("CREATE INDEX IF NOT EXISTS idx_gm_user ON group_members(user_id,status)"),
    r("CREATE TABLE IF NOT EXISTS group_reports(id INTEGER PRIMARY KEY AUTOINCREMENT,group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,reporter_id TEXT REFERENCES users(id) ON DELETE SET NULL,reason TEXT,resolved INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL)")]);
  const cols=(await r("PRAGMA table_info(posts)").all()).results.map(x=>x.name);
  for(const[n,t]of[["group_id","INTEGER"],["gstatus","TEXT NOT NULL DEFAULT 'published'"],["pinned","INTEGER NOT NULL DEFAULT 0"],["announcement","INTEGER NOT NULL DEFAULT 0"]])if(!cols.includes(n))await r(`ALTER TABLE posts ADD COLUMN ${n} ${t}`).run();
  await r("CREATE INDEX IF NOT EXISTS idx_posts_group ON posts(group_id,gstatus,id DESC)").run()}
const gMember=(c,gid,uid)=>q(c,"SELECT role,status FROM group_members WHERE group_id=? AND user_id=?",gid,uid).first();
const gNotify=(c,gid,roles,text,except)=>q(c,`INSERT INTO notifications(user_id,kind,message,ref,created_at) SELECT user_id,'group',?,?,? FROM group_members WHERE group_id=? AND status='member' AND role IN (${roles.map(x=>`'${x}'`).join(",")}) AND user_id<>?`,text,"group:"+gid,now(),gid,except||"").run().then(()=>emit(c.env,{t:"note"}));
/* Can this person see / act on a post? Posts outside groups: always. Group posts: public group = anyone can read, private = members only, acting needs membership. */
async function postGate(c,u,id,act){
  const p=await q(c,"SELECT id,author_id,group_id,gstatus FROM posts WHERE id=?",id).first();if(!p)return{err:J({error:"Not found"},404)};if(!p.group_id)return{p};
  const g=await q(c,"SELECT privacy,status FROM groups WHERE id=?",p.group_id).first(),m=await gMember(c,p.group_id,u.id),mem=m&&m.status==="member",staff=mem&&GSTAFF.includes(m.role),pa=u.role==="admin";
  if(!g||(g.status!=="active"&&!pa))return{err:J({error:"Not found"},404)};
  if(p.gstatus!=="published"&&!(p.author_id===u.id||staff||pa))return{err:J({error:"Not found"},404)};
  if(g.privacy==="private"&&!mem&&!pa)return{err:J({error:"This post is in a private group"},403)};
  if(act==="write"&&!mem&&!pa)return{err:J({error:"Join the group to do this"},403)};
  if(act==="write"&&g.status!=="active")return{err:J({error:"This group is suspended"},403)};
  return{p,staff:!!(staff||pa)}}
const GSEL="g.id,g.name,g.description,g.rules,g.category,g.location,g.avatar_key,g.cover_key,g.privacy,g.join_mode,g.post_mode,g.who_posts,g.status,g.suspend_reason,g.owner_id,g.is_featured,g.created_at,(SELECT COUNT(*) FROM group_members m WHERE m.group_id=g.id AND m.status='member') mc,(SELECT role FROM group_members m WHERE m.group_id=g.id AND m.user_id=?1 AND m.status='member') mrole,(SELECT status FROM group_members m WHERE m.group_id=g.id AND m.user_id=?1) mstat";
const gOut=(g,full)=>({id:g.id,name:g.name,desc:g.description||"",category:g.category||"",location:g.location||"",avatar:mediaUrl(g.avatar_key),cover:mediaUrl(g.cover_key),privacy:g.privacy,joinMode:g.join_mode,postMode:g.post_mode,whoPosts:g.who_posts,status:g.status,members:g.mc,featured:!!g.is_featured,created:g.created_at,me:g.mstat?{role:g.mrole||null,status:g.mstat}:null,...(full?{rules:g.rules||"",owner:g.owner_id,reason:g.suspend_reason||""}:{})});
async function gAccess(c,u,id){const g=await q(c,`SELECT ${GSEL} FROM groups g WHERE g.id=?2`,u.id,id).first(),pa=u.role==="admin";
  if(!g||(g.status!=="active"&&!pa&&g.mstat!=="member"))return{err:J({error:"Group not found"},404)};
  const mem=g.mstat==="member",role=mem?g.mrole:null;return{g,mem,role,pa,staff:pa||GSTAFF.includes(role),manager:pa||role==="owner"||role==="admin",owner:pa||role==="owner",canView:g.privacy==="public"||mem||pa}}
const gCheckKey=async(c,k,uid)=>!k||!!(await q(c,"SELECT 1 FROM media WHERE key=? AND owner_id=? AND scope='post' AND kind='image'",k,uid).first());
const gFields=async(c,b,u,a)=>{ // shared validation for create and edit. `a` = null when creating.
  const set={};
  if(b.name!==undefined){const n=str(b.name,60);if(n.length<3)return{err:"Enter the group name (3 or more characters)"};if(await q(c,"SELECT 1 FROM groups WHERE LOWER(name)=LOWER(?) AND id<>? AND status='active'",n,a?a.g.id:0).first())return{err:"A group with this name already exists"};set.name=n}
  if(b.description!==undefined)set.description=str(b.description,500);if(b.rules!==undefined)set.rules=str(b.rules,1500);if(b.location!==undefined)set.location=str(b.location,80);
  if(b.category!==undefined){const k=str(b.category,30);if(k&&!GCATS.includes(k))return{err:"Choose a category from the list"};set.category=k}
  for(const[k,col]of[["avatarKey","avatar_key"],["coverKey","cover_key"]])if(b[k]!==undefined){const v=str(b[k],120);if(!await gCheckKey(c,v,u.id))return{err:"Upload the picture again"};set[col]=v||null}
  return{set}};
const gSave=async(c,b,u,a)=>{ // the settings only the owner may change
  const set={},cfg=await grCfg(c);
  if(b.privacy!==undefined){if(!["public","private"].includes(b.privacy))return{err:"Choose public or private"};if(b.privacy==="private"&&!cfg.allowPrivate&&u.role!=="admin")return{err:"Private groups are not available right now"};set.privacy=b.privacy}
  if(b.joinMode!==undefined){if(!["open","approval"].includes(b.joinMode))return{err:"Invalid membership setting"};set.join_mode=b.joinMode}
  if(b.postMode!==undefined){if(!["direct","approval"].includes(b.postMode))return{err:"Invalid post setting"};set.post_mode=b.postMode}
  if(b.whoPosts!==undefined){if(!["members","staff"].includes(b.whoPosts))return{err:"Invalid posting setting"};set.who_posts=b.whoPosts}
  return{set}};
async function grPopular(c,u,cfg){const n=now(),cut=n-cfg.days*864e5,base="FROM groups g WHERE g.status='active' AND g.privacy='public' AND NOT EXISTS(SELECT 1 FROM group_members x WHERE x.group_id=g.id AND x.user_id=?1 AND x.status='blocked')";
  const fe=(await q(c,`SELECT ${GSEL} ${base} AND g.is_featured=1 AND (g.feat_start IS NULL OR g.feat_start<=?2) AND (g.feat_end IS NULL OR g.feat_end>=?2) ORDER BY g.id DESC LIMIT 8`,u.id,n).all()).results,ex=new Set(fe.map(x=>x.id));
  const po=(await q(c,`SELECT ${GSEL},(SELECT COUNT(*) FROM group_members x WHERE x.group_id=g.id AND x.status='member' AND x.role='member' AND x.created_at>?2)+2*(SELECT COUNT(DISTINCT p.author_id) FROM posts p WHERE p.group_id=g.id AND p.gstatus='published' AND p.created_at>?2) score ${base} ORDER BY score DESC,mc DESC LIMIT 12`,u.id,cut).all()).results.filter(x=>x.score>=cfg.minUnique&&!ex.has(x.id)).slice(0,8);
  return{featured:fe.map(g=>gOut(g)),popular:po.map(g=>({...gOut(g),score:g.score}))}}
route("GET","/groups/categories",async c=>{need(c);return J({categories:GCATS})});
route("GET","/groups/invitations",async c=>{const u=need(c);
  return J({invitations:(await q(c,`SELECT ${GSEL},(SELECT name FROM users WHERE id=m.invited_by) inviter FROM groups g JOIN group_members m ON m.group_id=g.id AND m.user_id=?1 AND m.status='invited' WHERE g.status='active' ORDER BY m.created_at DESC LIMIT 30`,u.id).all()).results.map(g=>({...gOut(g),inviter:g.inviter||""}))})});
route("GET","/groups",async c=>{
  const u=need(c),p=c.url.searchParams,view=p.get("view")||"discover",pg=Math.min(100,Math.max(0,Math.floor(+p.get("page"))||0)),b=[u.id];
  const w=["g.status='active'","NOT EXISTS(SELECT 1 FROM group_members x WHERE x.group_id=g.id AND x.user_id=?1 AND x.status='blocked')"];
  const s=str(p.get("q"),60).toLowerCase().replace(/[%_]/g,"");if(s){b.push("%"+s+"%");w.push(`(LOWER(g.name) LIKE ?${b.length} OR LOWER(COALESCE(g.description,'')) LIKE ?${b.length})`)}
  const cat=str(p.get("cat"),30);if(cat){b.push(cat);w.push("g.category=?"+b.length)}
  let order="mc DESC,g.id DESC";const cut=now()-7*864e5;
  if(view==="mine"){w.push("EXISTS(SELECT 1 FROM group_members x WHERE x.group_id=g.id AND x.user_id=?1 AND x.status IN ('member','requested','invited'))");order="COALESCE((SELECT MAX(p.created_at) FROM posts p WHERE p.group_id=g.id AND p.gstatus='published'),g.created_at) DESC,g.id DESC"}
  else if(view==="suggested"){const sc="((SELECT COUNT(*) FROM group_members x JOIN follows f ON f.following_id=x.user_id AND f.follower_id=?1 WHERE x.group_id=g.id AND x.status='member')*2+(CASE WHEN COALESCE(g.category,'')<>'' AND g.category IN (SELECT g2.category FROM groups g2 JOIN group_members m2 ON m2.group_id=g2.id AND m2.user_id=?1 AND m2.status='member') THEN 1 ELSE 0 END))";
    w.push("g.privacy='public'","NOT EXISTS(SELECT 1 FROM group_members x WHERE x.group_id=g.id AND x.user_id=?1)",sc+">0");order=sc+" DESC,mc DESC,g.id DESC"}
  else if(view==="active"){b.push(cut);const n=b.length;w.push("g.privacy='public'",`EXISTS(SELECT 1 FROM posts p WHERE p.group_id=g.id AND p.gstatus='published' AND p.created_at>?${n})`);order=`(SELECT COUNT(*) FROM posts p WHERE p.group_id=g.id AND p.gstatus='published' AND p.created_at>?${n}) DESC,g.id DESC`}
  const rs=(await q(c,`SELECT ${GSEL} FROM groups g WHERE ${w.join(" AND ")} ORDER BY ${order} LIMIT 31 OFFSET ${pg*30}`,...b).all()).results;
  return J({groups:rs.slice(0,30).map(g=>gOut(g)),more:rs.length>30,categories:GCATS})});
route("POST","/groups",async c=>{const u=need(c),b=await body(c.req),cfg=await grCfg(c);
  if(!cfg.allowCreate&&u.role!=="admin")return J({error:"Creating groups is not open right now"},403);
  if(u.role!=="admin"&&(await q(c,"SELECT COUNT(*) n FROM groups WHERE owner_id=? AND status='active'",u.id).first()).n>=cfg.maxPerUser)return J({error:`You can own up to ${cfg.maxPerUser} groups`},400);
  await mkRate(c,"SELECT COUNT(*) n FROM groups WHERE owner_id=? AND created_at>?",5,u.id,now()-36e5);
  const f=await gFields(c,{...b,name:b.name||""},u,null);if(f.err)return J({error:f.err},400);const o=await gSave(c,b,u,null);if(o.err)return J({error:o.err},400);const s={...f.set,...o.set};
  const priv=s.privacy==="private",id=(await q(c,"INSERT INTO groups(name,description,rules,category,location,avatar_key,cover_key,privacy,join_mode,post_mode,who_posts,owner_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",s.name,s.description||"",s.rules||"",s.category||"",s.location||"",s.avatar_key||null,s.cover_key||null,s.privacy||"public",priv?"approval":(s.join_mode||"open"),s.post_mode||"direct",s.who_posts||"members",u.id,now()).run()).meta.last_row_id;
  await q(c,"INSERT INTO group_members(group_id,user_id,role,status,created_at) VALUES(?,?,'owner','member',?)",id,u.id,now()).run();await dsLog(c,"group.create",s.name);return J({id},201)});
route("GET","/groups/(\\d+)",async c=>{const u=need(c),a=await gAccess(c,u,+c.p[0]);if(a.err)return a.err;const g=a.g,out=gOut(g,a.canView);
  if(!a.canView){delete out.rules}
  let staff=[],counts=null;
  if(a.canView){const ids=(await q(c,"SELECT user_id,role FROM group_members WHERE group_id=? AND status='member' AND role IN ('owner','admin','moderator') ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END LIMIT 12",g.id).all()).results,us=await usersByIds(c,ids.map(x=>x.user_id));staff=ids.map(x=>({user:us[x.user_id],role:x.role})).filter(x=>x.user)}
  if(a.staff)counts={requests:(await q(c,"SELECT COUNT(*) n FROM group_members WHERE group_id=? AND status='requested'",g.id).first()).n,pending:(await q(c,"SELECT COUNT(*) n FROM posts WHERE group_id=? AND gstatus='pending'",g.id).first()).n,reports:(await q(c,"SELECT COUNT(*) n FROM reports r JOIN posts p ON p.id=r.post_id WHERE p.group_id=? AND r.resolved=0",g.id).first()).n};
  return J({group:out,staff,counts,perms:{view:a.canView,post:a.canView&&a.mem&&g.status==="active"&&(g.who_posts==="members"||a.staff),staff:a.staff,manager:a.manager,owner:a.owner,announce:a.manager}})});
route("PATCH","/groups/(\\d+)",async c=>{const u=need(c),a=await gAccess(c,u,+c.p[0]);if(a.err)return a.err;if(!a.manager)return J({error:"Only the owner and admins can edit the group"},403);const b=await body(c.req);
  const f=await gFields(c,b,u,a);if(f.err)return J({error:f.err},400);let set=f.set;if(a.owner){const o=await gSave(c,b,u,a);if(o.err)return J({error:o.err},400);set={...set,...o.set}}
  if(set.privacy==="private")set.join_mode="approval";const k=Object.keys(set);if(k.length)await q(c,`UPDATE groups SET ${k.map(x=>x+"=?").join(",")} WHERE id=?`,...k.map(x=>set[x]),a.g.id).run();return J({ok:true})});
async function gDrop(c,id){for(const p of(await q(c,"SELECT id FROM posts WHERE group_id=?",id).all()).results)await dropPost(c,p.id);await q(c,"DELETE FROM groups WHERE id=?",id).run()}
route("DELETE","/groups/(\\d+)",async c=>{const u=need(c),a=await gAccess(c,u,+c.p[0]);if(a.err)return a.err;if(!a.owner)return J({error:"Only the owner can delete the group"},403);await gDrop(c,a.g.id);await dsLog(c,"group.delete",a.g.name);return J({ok:true})});
route("POST","/groups/(\\d+)/join",async c=>{const u=need(c),a=await gAccess(c,u,+c.p[0]);if(a.err)return a.err;const g=a.g,st=g.mstat;
  if(g.status!=="active")return J({error:"This group is not available"},403);if(st==="blocked")return J({error:"You cannot join this group"},403);if(st==="member")return J({status:"member"});
  if(st==="invited"||(g.privacy==="public"&&g.join_mode==="open")){await q(c,"INSERT INTO group_members(group_id,user_id,role,status,created_at) VALUES(?,?,'member','member',?) ON CONFLICT(group_id,user_id) DO UPDATE SET status='member'",g.id,u.id,now()).run();await gNotify(c,g.id,["owner","admin"],`${u.name} joined ${g.name}.`,u.id);return J({status:"member"})}
  if(st==="requested")return J({status:"requested"});
  await q(c,"INSERT INTO group_members(group_id,user_id,role,status,created_at) VALUES(?,?,'member','requested',?)",g.id,u.id,now()).run();await gNotify(c,g.id,["owner","admin"],`${u.name} asked to join ${g.name}.`,u.id);return J({status:"requested"})});
route("POST","/groups/(\\d+)/leave",async c=>{const u=need(c),a=await gAccess(c,u,+c.p[0]);if(a.err)return a.err;if(a.role==="owner")return J({error:"The owner cannot leave the group. Delete the group instead"},400);
  await q(c,"DELETE FROM group_members WHERE group_id=? AND user_id=? AND status IN ('member','requested','invited')",a.g.id,u.id).run();return J({ok:true})});
route("POST","/groups/(\\d+)/invite",async c=>{const u=need(c),a=await gAccess(c,u,+c.p[0]);if(a.err)return a.err;const b=await body(c.req),uid=str(b.userId,60);
  if(!(a.mem&&(a.g.privacy==="public"||GSTAFF.includes(a.role)))&&!a.pa)return J({error:a.g.privacy==="private"?"Only group staff can invite to a private group":"Join the group to invite people"},403);
  if(a.g.status!=="active")return J({error:"This group is not available"},403);
  const t=await q(c,"SELECT id,name,status FROM users WHERE id=?",uid).first();if(!t||t.status!=="active"||await blocked(c,u.id,uid))return J({error:"Person not found"},404);
  const m=await gMember(c,a.g.id,uid);if(m&&m.status==="member")return J({error:"Already a member"},409);if(m&&m.status==="blocked")return J({error:"This person is blocked from the group"},403);
  if(m&&m.status==="requested"){await q(c,"UPDATE group_members SET status='member' WHERE group_id=? AND user_id=?",a.g.id,uid).run();await note(c,uid,`Your request to join ${a.g.name} was approved.`,"group:"+a.g.id);return J({status:"member"})}
  await mkRate(c,"SELECT COUNT(*) n FROM group_members WHERE invited_by=? AND created_at>?",30,u.id,now()-36e5);
  await q(c,"INSERT OR REPLACE INTO group_members(group_id,user_id,role,status,invited_by,created_at) VALUES(?,?,'member','invited',?,?)",a.g.id,uid,u.id,now()).run();await note(c,uid,`${u.name} invited you to join ${a.g.name}.`,"group:"+a.g.id);return J({status:"invited"},201)});
route("GET","/groups/(\\d+)/members",async c=>{const u=need(c),a=await gAccess(c,u,+c.p[0]);if(a.err)return a.err;if(!a.canView)return J({error:"This is a private group"},403);
  const p=c.url.searchParams,st=["member","requested","invited","blocked"].includes(p.get("status"))?p.get("status"):"member";if(st!=="member"&&!a.manager)return J({error:"Not allowed"},403);
  const s="%"+str(p.get("q"),60).toLowerCase().replace(/[%_]/g,"")+"%";
  const rs=(await q(c,"SELECT m.user_id,m.role,m.created_at t FROM group_members m JOIN users u ON u.id=m.user_id WHERE m.group_id=?1 AND m.status=?2 AND (LOWER(u.name) LIKE ?3 OR u.username LIKE ?3) ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'moderator' THEN 2 ELSE 3 END,m.created_at LIMIT 100",a.g.id,st,s).all()).results,us=await usersByIds(c,rs.map(x=>x.user_id));
  return J({members:rs.map(x=>({user:us[x.user_id],role:x.role,t:x.t})).filter(x=>x.user)})});
route("POST","/groups/(\\d+)/manage",async c=>{const u=need(c),a=await gAccess(c,u,+c.p[0]);if(a.err)return a.err;const b=await body(c.req),uid=str(b.userId,60),act=str(b.action,12),t=await gMember(c,a.g.id,uid);
  if(!t)return J({error:"Person not found in this group"},404);if(!a.manager)return J({error:"Only the owner and admins can do this"},403);if(uid===u.id&&act!=="setrole")return J({error:"You cannot do this to yourself"},400);
  if(act==="approve"||act==="reject"){if(!["requested","invited"].includes(t.status))return J({error:"There is no request to answer"},400);
    if(act==="approve"){await q(c,"UPDATE group_members SET status='member' WHERE group_id=? AND user_id=?",a.g.id,uid).run();await note(c,uid,`Your request to join ${a.g.name} was approved.`,"group:"+a.g.id)}else await q(c,"DELETE FROM group_members WHERE group_id=? AND user_id=?",a.g.id,uid).run();return J({ok:true})}
  if(["remove","block","unblock"].includes(act)){if(t.role==="owner")return J({error:"The owner cannot be removed"},400);if(t.role==="admin"&&!a.owner)return J({error:"Only the owner can change an admin"},403);
    if(act==="remove")await q(c,"DELETE FROM group_members WHERE group_id=? AND user_id=?",a.g.id,uid).run();else if(act==="block")await q(c,"UPDATE group_members SET status='blocked',role='member' WHERE group_id=? AND user_id=?",a.g.id,uid).run();else{if(t.status!=="blocked")return J({error:"This person is not blocked"},400);await q(c,"DELETE FROM group_members WHERE group_id=? AND user_id=?",a.g.id,uid).run()}return J({ok:true})}
  if(act==="setrole"){if(!a.owner)return J({error:"Only the owner can change roles"},403);const r=str(b.role,12);if(!["admin","moderator","member"].includes(r))return J({error:"Invalid role"},400);if(t.status!=="member"||t.role==="owner")return J({error:"Cannot change this role"},400);
    await q(c,"UPDATE group_members SET role=? WHERE group_id=? AND user_id=?",r,a.g.id,uid).run();if(r!=="member")await note(c,uid,`You are now ${r==="admin"?"an admin":"a moderator"} of ${a.g.name}.`,"group:"+a.g.id);return J({ok:true})}
  return J({error:"Invalid action"},400)});
route("GET","/groups/(\\d+)/feed",async c=>{const u=need(c),a=await gAccess(c,u,+c.p[0]);if(a.err)return a.err;if(!a.canView)return J({error:"This is a private group. Join to see its posts."},403);
  const p=c.url.searchParams,before=Math.floor(+p.get("before"))||0;
  if(p.get("pending")==="1"){if(!a.staff)return J({error:"Not allowed"},403);return J(await shapePosts(c,(await q(c,`${PSEL} WHERE p.group_id=?3 AND p.gstatus='pending' AND ${VISB} ORDER BY p.id DESC LIMIT 50`,0,u.id,a.g.id).all()).results))}
  const rows=(await q(c,`${PSEL} WHERE p.group_id=?3 AND p.gstatus='published' AND ${VISB}${before?" AND p.id<?4":""} ORDER BY p.pinned DESC,p.id DESC LIMIT 21`,...[0,u.id,a.g.id].concat(before?[before]:[])).all()).results;
  const d=await shapePosts(c,rows.slice(0,20)),mine=!before&&a.mem?await shapePosts(c,(await q(c,`${PSEL} WHERE p.group_id=?3 AND p.gstatus='pending' AND p.author_id=?2 ORDER BY p.id DESC LIMIT 10`,0,u.id,a.g.id).all()).results):{posts:[],users:{}};
  return J({...d,users:{...d.users,...mine.users},mine:mine.posts,more:rows.length>20})});
route("POST","/groups/(\\d+)/post-action",async c=>{const u=need(c),a=await gAccess(c,u,+c.p[0]);if(a.err)return a.err;const b=await body(c.req),pid=Math.floor(+b.postId)||0,act=str(b.action,10),p=await q(c,"SELECT id,author_id,body,gstatus,pinned FROM posts WHERE id=? AND group_id=?",pid,a.g.id).first();
  if(!p)return J({error:"Post not found"},404);
  if(act==="edit"){if(p.author_id!==u.id)return J({error:"You can edit only your own posts"},403);const t=str(b.body,2000);if(!t)return J({error:"The post cannot be empty"},400);await q(c,"UPDATE posts SET body=? WHERE id=?",t,pid).run();return J({ok:true})}
  if(!a.staff)return J({error:"Not allowed"},403);
  if(act==="approve"){if(p.gstatus!=="pending")return J({error:"This post is not waiting"},400);await q(c,"UPDATE posts SET gstatus='published' WHERE id=?",pid).run();await note(c,p.author_id,`Your post in ${a.g.name} was approved.`,"group:"+a.g.id);return J({ok:true})}
  if(act==="reject"){if(p.gstatus!=="pending")return J({error:"This post is not waiting"},400);await dropPost(c,pid);await note(c,p.author_id,`Your post in ${a.g.name} was not approved.`,"group:"+a.g.id);return J({ok:true})}
  if(act==="remove"){if(!a.manager&&p.author_id===a.g.owner_id)return J({error:"Only the owner and admins can remove the owner's posts"},403);await dropPost(c,pid);if(p.author_id!==u.id)await note(c,p.author_id,`Your post in ${a.g.name} was removed by the group staff.`,"group:"+a.g.id);return J({ok:true})}
  if(act==="pin"||act==="unpin"){if(!a.manager)return J({error:"Only the owner and admins can pin posts"},403);await q(c,"UPDATE posts SET pinned=? WHERE id=?",act==="pin"?1:0,pid).run();return J({ok:true})}
  return J({error:"Invalid action"},400)});
route("GET","/groups/(\\d+)/reports",async c=>{const u=need(c),a=await gAccess(c,u,+c.p[0]);if(a.err)return a.err;if(!a.staff)return J({error:"Not allowed"},403);
  return J({reports:(await q(c,"SELECT r.id,r.post_id,r.reason,r.created_at t,substr(p.body,1,140) body,u.name FROM reports r JOIN posts p ON p.id=r.post_id JOIN users u ON u.id=p.author_id WHERE p.group_id=? AND r.resolved=0 ORDER BY r.id DESC LIMIT 50",a.g.id).all()).results})});
route("POST","/groups/(\\d+)/reports/(\\d+)",async c=>{const u=need(c),a=await gAccess(c,u,+c.p[0]);if(a.err)return a.err;if(!a.staff)return J({error:"Not allowed"},403);const b=await body(c.req),rp=await q(c,"SELECT r.id,r.post_id FROM reports r JOIN posts p ON p.id=r.post_id WHERE r.id=? AND p.group_id=?",+c.p[1],a.g.id).first();if(!rp)return J({error:"Not found"},404);
  if(b.action==="remove")await dropPost(c,rp.post_id);else await q(c,"UPDATE reports SET resolved=1 WHERE id=?",rp.id).run();return J({ok:true})});
route("POST","/groups/(\\d+)/report",async c=>{const u=need(c),a=await gAccess(c,u,+c.p[0]);if(a.err)return a.err;const b=await body(c.req),why=str(b.reason,300);if(why.length<3)return J({error:"Tell us what is wrong with this group"},400);if(a.role==="owner")return J({error:"You cannot report your own group"},400);
  await mkRate(c,"SELECT COUNT(*) n FROM group_reports WHERE reporter_id=? AND created_at>?",5,u.id,now()-36e5);
  if(!await q(c,"SELECT 1 FROM group_reports WHERE group_id=? AND reporter_id=? AND resolved=0",a.g.id,u.id).first()){await q(c,"INSERT INTO group_reports(group_id,reporter_id,reason,created_at) VALUES(?,?,?,?)",a.g.id,u.id,why,now()).run();
    await q(c,"INSERT INTO notifications(user_id,kind,message,ref,created_at) SELECT id,'group',?,?,? FROM users WHERE role='admin' AND status='active'",`Group report: ${a.g.name.slice(0,40)}`,"group:"+a.g.id,now()).run();await emit(c.env,{t:"note"})}return J({ok:true})});

// ---- Groups management (Admin only) ----
route("GET","/admin/groups",async c=>{adm(c);const p=c.url.searchParams,st=p.get("status")==="suspended"?"suspended":p.get("status")==="active"?"active":"",s="%"+str(p.get("q"),60).toLowerCase().replace(/[%_]/g,"")+"%";
  const rs=(await q(c,`SELECT g.id,g.name,g.privacy,g.status,g.suspend_reason,g.is_featured,g.feat_start,g.feat_end,g.created_at,u.name owner,u.username ouser,(SELECT COUNT(*) FROM group_members m WHERE m.group_id=g.id AND m.status='member') mc,(SELECT COUNT(*) FROM posts x WHERE x.group_id=g.id) pc,(SELECT COUNT(*) FROM group_reports r WHERE r.group_id=g.id AND r.resolved=0)+(SELECT COUNT(*) FROM reports r JOIN posts x ON x.id=r.post_id WHERE x.group_id=g.id AND r.resolved=0) rc FROM groups g JOIN users u ON u.id=g.owner_id WHERE LOWER(g.name) LIKE ?1${st?" AND g.status=?2":""} ORDER BY rc DESC,g.id DESC LIMIT 100`,...(st?[s,st]:[s])).all()).results;
  const reps=(await q(c,"SELECT r.id,r.group_id,r.reason,r.created_at t,g.name gname,ru.name rname FROM group_reports r JOIN groups g ON g.id=r.group_id LEFT JOIN users ru ON ru.id=r.reporter_id WHERE r.resolved=0 ORDER BY r.id DESC LIMIT 100").all()).results;
  return J({cfg:await grCfg(c),groups:rs.map(g=>({id:g.id,name:g.name,privacy:g.privacy,status:g.status,reason:g.suspend_reason||"",featured:!!g.is_featured,featStart:g.feat_start,featEnd:g.feat_end,created:g.created_at,owner:g.owner,ownerUser:g.ouser,members:g.mc,posts:g.pc,reports:g.rc})),reports:reps})});
route("POST","/admin/groups/(\\d+)/action",async c=>{adm(c);const b=await body(c.req),id=+c.p[0],g=await q(c,"SELECT id,name,owner_id,status FROM groups WHERE id=?",id).first();if(!g)return J({error:"Not found"},404);const act=str(b.action,12);
  if(act==="suspend"){const why=str(b.reason,200);if(why.length<3)return J({error:"Write the reason (the owner will see it)"},400);await q(c,"UPDATE groups SET status='suspended',suspend_reason=?,is_featured=0 WHERE id=?",why,id).run();await note(c,g.owner_id,`Your group ${g.name} was suspended: ${why}`,"group:"+id)}
  else if(act==="restore"){await q(c,"UPDATE groups SET status='active',suspend_reason=NULL WHERE id=?",id).run();await note(c,g.owner_id,`Your group ${g.name} is active again.`,"group:"+id)}
  else if(act==="delete"){await gDrop(c,id);await note(c,g.owner_id,`Your group ${g.name} was removed by the administrator.`,"")}
  else if(act==="feature"||act==="unfeature"){const ss=mkTime(b.startsAt),ee=mkTime(b.endsAt);if(Number.isNaN(ss)||Number.isNaN(ee)||(ss&&ee&&ee<ss))return J({error:"Check the start and end dates"},400);if(act==="feature"&&g.status!=="active")return J({error:"Only active groups can be featured"},400);
    await q(c,"UPDATE groups SET is_featured=?,feat_start=?,feat_end=? WHERE id=?",act==="feature"?1:0,act==="feature"?ss:null,act==="feature"?ee:null,id).run()}
  else return J({error:"Invalid action"},400);await dsLog(c,"group."+act,g.name);return J({ok:true})});
route("POST","/admin/groups/reports/(\\d+)/resolve",async c=>{adm(c);const b=await body(c.req),r=await q(c,"SELECT group_id FROM group_reports WHERE id=?",+c.p[0]).first();if(!r)return J({error:"Not found"},404);
  if(b.action==="suspend"){const why=str(b.reason,200)||"Reported and reviewed by the administrator";const g=await q(c,"SELECT name,owner_id FROM groups WHERE id=?",r.group_id).first();await q(c,"UPDATE groups SET status='suspended',suspend_reason=?,is_featured=0 WHERE id=?",why,r.group_id).run();await q(c,"UPDATE group_reports SET resolved=1 WHERE group_id=?",r.group_id).run();if(g)await note(c,g.owner_id,`Your group ${g.name} was suspended: ${why}`,"group:"+r.group_id)}
  else await q(c,"UPDATE group_reports SET resolved=1 WHERE id=?",+c.p[0]).run();await dsLog(c,"group.report."+(b.action||"dismiss"),"#"+r.group_id);return J({ok:true})});
route("POST","/admin/groups/config",async c=>{adm(c);const b=await body(c.req),cur=await grCfg(c),n=Math.floor(+b.maxPerUser),cfg={allowCreate:b.allowCreate===undefined?cur.allowCreate:b.allowCreate?1:0,allowPrivate:b.allowPrivate===undefined?cur.allowPrivate:b.allowPrivate?1:0,maxPerUser:Number.isFinite(n)&&n>=1&&n<=50?n:cur.maxPerUser};
  await q(c,"INSERT INTO app_settings(key,value) VALUES('groups_cfg',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",JSON.stringify(cfg)).run();await dsLog(c,"group.config",JSON.stringify(cfg));return J(cfg)});

// ---- Android app link (Digital Asset Links), Admin only ----
const alOk=v=>Array.isArray(v)&&v.length>0&&v.length<=10&&v.every(x=>x&&Array.isArray(x.relation)&&x.relation.length&&x.target&&x.target.namespace==="android_app"&&typeof x.target.package_name==="string"&&/^[A-Za-z][\w]*(\.[A-Za-z][\w]*)+$/.test(x.target.package_name)&&Array.isArray(x.target.sha256_cert_fingerprints)&&x.target.sha256_cert_fingerprints.length>0&&x.target.sha256_cert_fingerprints.every(f=>/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/i.test(f)));
route("GET","/admin/app",async c=>{adm(c);const r=await q(c,"SELECT value FROM app_settings WHERE key='assetlinks'").first();let pk=[];try{pk=[...new Set(JSON.parse((r&&r.value)||"[]").map(x=>x.target.package_name))]}catch(e){}return J({links:r?r.value:null,packages:pk})});
route("POST","/admin/app/assetlinks",async c=>{adm(c);const b=await body(c.req),t=String(b.json||"").trim();if(t.length>6000)return J({error:"That text is too long"},400);let v;try{v=JSON.parse(t)}catch(e){return J({error:"That is not valid JSON. Paste the whole assetlinks.json text from PWABuilder."},400)}
  if(!alOk(v))return J({error:"This does not look like an Android assetlinks.json (it needs the package name and the SHA-256 fingerprint)."},400);
  await q(c,"INSERT INTO app_settings(key,value) VALUES('assetlinks',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",JSON.stringify(v,null,2)).run();await dsLog(c,"app.assetlinks.save",v.map(x=>x.target.package_name).join(","));return J({ok:true})});
route("DELETE","/admin/app/assetlinks",async c=>{adm(c);await q(c,"DELETE FROM app_settings WHERE key='assetlinks'").run();await dsLog(c,"app.assetlinks.delete","");return J({ok:true})});
route("GET","/ws",async c=>{const u=need(c);if(c.req.headers.get("Upgrade")!=="websocket")return J({error:"Expected WebSocket"},426);
  return hub(c.env).fetch(new Request("https://hub/ws?u="+encodeURIComponent(u.id),c.req))});

let schemaReady=null;
async function ensureSchema(env){ // adds anything an older database is missing, so no manual SQL is needed
  const cols=async t=>(await env.DB.prepare(`PRAGMA table_info(${t})`).all()).results.map(r=>r.name);
  const add=async(t,c,def)=>{if(!(await cols(t)).includes(c))await env.DB.prepare(`ALTER TABLE ${t} ADD COLUMN ${c} ${def}`).run()};
  await add("posts","likes_adjust","INTEGER NOT NULL DEFAULT 0");await add("users","followers_adjust","INTEGER NOT NULL DEFAULT 0");await add("media","kind","TEXT NOT NULL DEFAULT 'image'");await add("posts","bg","TEXT");await add("media","market","INTEGER NOT NULL DEFAULT 0");await add("users","is_manager","INTEGER NOT NULL DEFAULT 0");await add("users","is_verified","INTEGER NOT NULL DEFAULT 0");await add("notifications","ref","TEXT");
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS post_shares(post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at INTEGER NOT NULL, PRIMARY KEY(post_id,user_id))").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS stories(id INTEGER PRIMARY KEY AUTOINCREMENT, author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, media_key TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'image', caption TEXT, created_at INTEGER NOT NULL)").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_stories_time ON stories(created_at)").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS comment_likes(comment_id INTEGER NOT NULL REFERENCES comments(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at INTEGER NOT NULL, PRIMARY KEY(comment_id,user_id))").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS post_views(post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, kind TEXT NOT NULL CHECK(kind IN ('post','reel')), created_at INTEGER NOT NULL, PRIMARY KEY(post_id,user_id,kind))").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS story_views(story_id INTEGER NOT NULL REFERENCES stories(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at INTEGER NOT NULL, PRIMARY KEY(story_id,user_id))").run();await mkSchema(env);await dsSchema(env);await sxSchema(env);await grSchema(env)}
const ensureReady=env=>{if(!schemaReady)schemaReady=ensureSchema(env).catch(e=>{schemaReady=null;throw e});return schemaReady};
const msg=e=>String(e&&e.message||e).slice(0,140);
async function health(env){const out={database:false,pictures_bucket:!!bucket(env),realtime:!!env.HUB,admin_email_set:!!(env.ADMIN_EMAIL||"").trim(),chairman_email_set:!!(env.CHAIRMAN_EMAIL||"").trim()};
  try{await ensureReady(env);const ti=async t=>(await env.DB.prepare(`PRAGMA table_info(${t})`).all()).results.map(r=>r.name);
    out.database=true;out.tables=(await env.DB.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").first()).n;
    out.columns_ok=(await ti("posts")).includes("likes_adjust")&&(await ti("users")).includes("followers_adjust")&&(await ti("media")).includes("kind")}catch(e){out.error=msg(e)}
  return J(out)}
export default{
  async fetch(req,env){
    const url=new URL(req.url);
    if(url.pathname==="/.well-known/assetlinks.json"){ // connects the Android app to this website (set by the Admin)
      try{await ensureReady(env);const r=await env.DB.prepare("SELECT value FROM app_settings WHERE key='assetlinks'").first();if(r)return new Response(r.value,{headers:{"Content-Type":"application/json","Cache-Control":"public, max-age=300","Access-Control-Allow-Origin":"*"}})}catch(e){console.error(e)}
      return new Response("Not found",{status:404})}
    if(!url.pathname.startsWith("/api/"))return env.ASSETS.fetch(req);
    if(!["GET","HEAD"].includes(req.method)){const o=req.headers.get("Origin");if(o&&o!==url.origin)return J({error:"Bad origin"},403)}
    if(url.pathname==="/api/health")return health(env);
    let u=null;try{await ensureReady(env);u=await who(req,env)}catch(e){console.error(e);return J({error:"Server error: "+msg(e)},500)}
    for(const[m,re,fn]of routes){if(m!==req.method)continue;const x=re.exec(url.pathname.slice(4));
      if(x){try{return await fn({req,env,u,url,p:x.slice(1)})}catch(e){if(e instanceof Response)return e;console.error(e);return J({error:"Server error: "+msg(e)},500)}}}
    return J({error:"Not found"},404)},
  async scheduled(ev,env,ctx){ctx.waitUntil(cleanup(env))}};

// Durable Object: keeps WebSocket connections and relays events. Reachable only through the Worker above.
export class ChatRoom{
  constructor(state){this.state=state}
  async fetch(req){
    const url=new URL(req.url);
    if(url.pathname==="/ws"){const[c,s]=Object.values(new WebSocketPair());this.state.acceptWebSocket(s,[url.searchParams.get("u")]);return new Response(null,{status:101,webSocket:c})}
    if(url.pathname==="/emit"){const{event,to}=await req.json();
      for(const ws of this.state.getWebSockets())if(!to||this.state.getTags(ws).some(t=>to.includes(t)))try{ws.send(JSON.stringify(event))}catch{}
      return new Response("ok")}
    return new Response("Not found",{status:404})}
  webSocketMessage(){}
  webSocketClose(ws){try{ws.close()}catch{}}}
