/* Safana Connect service worker.
   - The app opens from its saved copy when there is no internet (offline page if nothing is saved yet).
   - Private data is never saved here: every /api/ request (login, posts, messages, pictures) goes straight to the network.
   Change VERSION whenever you want phones to drop the old saved files. */
const VERSION="sfn-v2";
const SHELL="shell-"+VERSION, RUNTIME="runtime-"+VERSION, OFFLINE="/offline.html";
const OPTIONAL=["/manifest.webmanifest","/icons/icon-192.png","/icons/icon-512.png","/favicon.ico"]; // nice to have: a missing one never stops the install

self.addEventListener("install",e=>{
  e.waitUntil((async()=>{
    const c=await caches.open(SHELL);
    await c.add(OFFLINE);                                      // the offline page must be saved or the install fails
    await Promise.allSettled([...OPTIONAL.map(u=>c.add(u)),c.add(new Request("/",{cache:"reload"}))]); // everything else is saved when it can be
    await self.skipWaiting();
  })());
});
self.addEventListener("activate",e=>{
  e.waitUntil((async()=>{
    for(const k of await caches.keys())if(![SHELL,RUNTIME].includes(k))await caches.delete(k);
    await self.clients.claim();
  })());
});
self.addEventListener("message",e=>{if(e.data&&e.data.type==="SKIP_WAITING")self.skipWaiting()});

const isStatic=p=>p.startsWith("/icons/")||p==="/manifest.webmanifest"||p==="/favicon.ico";
self.addEventListener("fetch",e=>{
  const req=e.request,url=new URL(req.url);
  if(req.method!=="GET"||url.origin!==location.origin)return;                 // other sites and writes: not ours
  if(url.pathname.startsWith("/api/")||url.pathname.startsWith("/.well-known/"))return; // private or special: network only
  if(req.mode==="navigate"){
    e.respondWith((async()=>{
      try{
        const res=await fetch(req);
        if(res.ok&&res.type==="basic"){const c=await caches.open(SHELL);c.put("/",res.clone())}
        return res;
      }catch(err){
        return (await caches.match("/"))||(await caches.match(OFFLINE))||new Response("You are offline.",{status:503,headers:{"Content-Type":"text/plain"}});
      }
    })());
    return;
  }
  if(isStatic(url.pathname)){                                                  // saved copy first, refreshed in the background
    e.respondWith((async()=>{
      const c=await caches.open(SHELL),hit=await c.match(req);
      const net=fetch(req).then(r=>{if(r.ok)c.put(req,r.clone());return r}).catch(()=>hit);
      return hit||net;
    })());
    return;
  }
  e.respondWith((async()=>{                                                    // anything else: internet first, saved copy if offline
    try{const r=await fetch(req);if(r.ok&&r.type==="basic"){const c=await caches.open(RUNTIME);c.put(req,r.clone())}return r}
    catch(err){const hit=await caches.match(req);if(hit)return hit;throw err}
  })());
});
