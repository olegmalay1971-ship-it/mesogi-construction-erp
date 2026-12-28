// Запуск ERP без интернета. Есть связь: берём свежую версию с сайта и запоминаем её. Нет связи: открываем запомненную.
// Данные (записи, сметы) здесь не хранятся, их ведёт app.js.
const CACHE='mesogi-erp-shell-v3';
const SHELL=['/','/styles.css','/app.js','/ledger.js','/pdf.js','/vendor/pdfmake.min.js','/vendor/pdf-fonts.js','/manifest.webmanifest','/icon-180.png','/icon-192.png','/icon-512.png'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(CACHE).then(c=>c.addAll(SHELL.map(u=>new Request(u,{cache:'reload'})))).then(()=>self.skipWaiting()))});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(k=>k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim()))});
self.addEventListener('fetch',e=>{
 const url=new URL(e.request.url),page=e.request.mode==='navigate';
 if(e.request.method!=='GET'||url.origin!==location.origin||(!page&&!SHELL.includes(url.pathname)))return;
 const key=page?'/':url.pathname;
 const fresh=fetch(url.href,{cache:'no-cache',credentials:'same-origin'}).then(async res=>{if(res.ok&&!res.redirected)await(await caches.open(CACHE)).put(key,res.clone());return res});
 e.waitUntil(fresh.catch(()=>{}));
 const slow=new Promise(resolve=>setTimeout(resolve,4000));
 e.respondWith((async()=>{try{const res=await Promise.race([fresh,slow]);if(res&&res.status<500)return res}catch(_){}return(await caches.match(key,{cacheName:CACHE}))||fresh})());
});
