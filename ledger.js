// Учёт по объектам: просмотр, внесение с телефона и отчёты.
// База остаётся в Google Таблицах «Учёт …». Здесь только последняя загруженная копия и записи, которые ждут отправки.
(()=>{
const DB_NAME='mesogi-ledger';
const EXPENSE_TYPES=['Материалы','Топливо','Подрядчик','Мусор и туалет','Напитки и мелочи','Со склада'];
const WORK_STATUSES=['Не начато','В работе','Выполнено','Проверить','Отменено'];
const TOOL='tool',ADVANCE='Аванс от КБ';
const view=$('#ledgerView'),modal=$('#entryModal'),entryBody=$('#entryBody');
let overview=null,people=null,details={},outbox=[],page='home',objectId='',objectTab='subs',openSubs=new Set(),expenseSearch='',loading='',problem='',sending=null;
const report={objectId:'',audience:'owner',stage:'interim',subs:null};
let drill={key:'',objectId:''},subName='',subBack='object',showClosed=false;

/* ---------- память телефона ---------- */
const db=new Promise((resolve,reject)=>{const r=indexedDB.open(DB_NAME,1);r.onupgradeneeded=()=>{r.result.createObjectStore('cache');r.result.createObjectStore('outbox',{keyPath:'id'})};r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)});
async function store(name,mode,fn){const base=await db;return new Promise((resolve,reject)=>{const t=base.transaction(name,mode),q=fn(t.objectStore(name));t.oncomplete=()=>resolve(q&&q.result);t.onerror=t.onabort=()=>reject(t.error)})}
const cacheGet=key=>store('cache','readonly',s=>s.get(key)).catch(()=>null);
const cachePut=(key,value)=>store('cache','readwrite',s=>s.put(value,key)).catch(e=>console.warn('Cache write failed',e));
const saveEntry=entry=>store('outbox','readwrite',s=>s.put(entry));
const dropEntry=id=>store('outbox','readwrite',s=>s.delete(id));

/* ---------- мелочи ---------- */
const num=v=>typeof v==='number'?v:0;
const cash=v=>money(num(v));
const parseNum=v=>{const n=Number(String(v??'').replace(/\s/g,'').replace(',','.'));return Number.isFinite(n)?n:0};
const dateText=iso=>/^\d{4}-\d{2}-\d{2}$/.test(iso||'')?iso.split('-').reverse().join('.'):(iso||'без даты');
const pct=v=>new Intl.NumberFormat('ru-RU',{maximumFractionDigits:1}).format(v*100)+'%';
const connected=()=>{const c=syncConfig();return !!(c.url&&c.token)};
const objects=()=>overview?.objects||[];
const isArchive=o=>o.subs.length>0&&o.subs.every(s=>s.status==='закрыто');
const active=()=>objects().filter(o=>!isArchive(o));
const byObject=id=>details[id]||objects().find(o=>o.id===id);
const openSubsOf=o=>(o?.subs||[]).filter(s=>s.status!=='закрыто');
const tile=(o,label)=>num((o.tiles||[]).find(t=>t.label.startsWith(label))?.value);
const doneShare=w=>typeof w.done==='number'?w.done:w.status==='Выполнено'?1:0;
const priced=w=>typeof w.sum==='number';

/* ---------- связь с Google ---------- */
async function ask(action,payload={}){
 const data=await googlePost({action,...payload});
 if(data?.error==='Unknown action'){const e=new Error('old-script');e.oldScript=true;throw e}
 if(data?.error==='Unauthorized'){const e=new Error('bad-code');e.badCode=true;throw e}
 if(!data||data.error&&!data.invalid)throw new Error(data?.error||'Google не ответил');
 return data;
}
const problemOf=e=>e.badCode?'bad-code':e.oldScript?'old-script':'no-answer';
async function load(what,fn){
 if(!connected()||!navigator.onLine)return;
 loading=what;draw();
 try{await fn();problem=''}catch(e){console.warn('Ledger load failed',what,e);problem=problemOf(e)}
 loading='';draw();
}
// Ответы, полученные из Google после запуска. Копия из памяти телефона сюда не входит: зелёной она быть не должна.
const live=new WeakSet();
const loadOverview=()=>load('overview',async()=>{overview=await ask('ledgers');live.add(overview);await cachePut('overview',overview)});
const loadPeople=()=>load('people',async()=>{people=await ask('people');live.add(people);await cachePut('people',people)});
// Какие объекты загружены из таблицы после запуска, а какие загружаются сейчас: PDF из старой копии отдавать нельзя.
const freshObjects=new Set(),busyObjects=new Set();
async function loadObject(id){
 busyObjects.add(id);
 try{await load(id,async()=>{const data=await ask('ledger',{objectId:id});if(data.error)throw new Error(data.error);details[id]=data;live.add(data);freshObjects.add(id);await cachePut('object:'+id,data)})}
 finally{busyObjects.delete(id);draw()}
}
async function refresh(){
 if(sending)await sending;
 // Открытую смету обновляем первой: на неё сейчас и смотрят.
 if(page==='estimate'&&est.page){await loadObject(est.page);if(problem)return}
 await loadOverview();
 if(problem)return;
 await loadPeople();
 if(page==='journal'||page==='flow'){for(const o of journalObjects())await loadObject(o.id);return}
 if(page==='estimates'){for(const o of estObjects())await loadObject(o.id);return}
 if(page==='estimate')return;
 if(page==='drill'){if(drill.key==='unpaid')for(const o of drillObjects())await loadObject(o.id);return}
 const id=page==='object'||page==='sub'?objectId:page==='reports'?report.objectId:'';
 if(id)await loadObject(id);
}

/* ---------- отправка записей ---------- */
async function enqueue(action,entry,label){
 const item={id:'E-'+uid(),action,entry,label,createdAt:Date.now(),state:'wait'};
 item.entry.id=item.id;
 try{await saveEntry(item)}catch(e){console.error(e);alert('Запись НЕ сохранена: в телефоне нет места. Освободите память и повторите.');return false}
 outbox.push(item);draw();
 toast(navigator.onLine&&connected()?'Записано, отправляю в таблицу':'Сохранено в телефоне, уйдёт при связи');
 send();return true;
}
// Цифры обновляем уже после отправки: запись, добавленная во время обновления, уходит сразу.
function send(){if(!sending)sending=sendAll().finally(()=>{sending=null;draw()}).then(reloadAfter);return sending}
async function sendAll(){
 if(!navigator.onLine||!connected())return;
 const touched=new Set();let done=0;
 for(;;){
  const item=outbox.find(x=>x.state==='wait'&&!x.failed);if(!item)break;
  item.busy=true;
  try{
   const data=await ask(item.action,{entry:item.entry});
   if(data.ok){keepMark(item,data);await dropEntry(item.id);outbox=outbox.filter(x=>x!==item);done++;touched.add(item.entry.objectId||'')}
   else{delete item.busy;item.state=data.duplicates?'twin':'bad';item.twins=data.duplicates;item.error=data.error;await saveEntry(item)}
   problem='';
  }catch(e){console.warn('Ledger entry not sent',e);item.failed=true;problem=problemOf(e)}
  delete item.busy;
  draw();
 }
 outbox.forEach(x=>delete x.failed);
 if(done)toast(done===1?'Внесено в таблицу':`Внесено в таблицу: ${done}`);
 return done?touched:null;
}
async function reloadAfter(touched){
 if(!touched)return;
 await loadOverview();await loadPeople();
 for(const id of touched)if(id&&(details[id]||(page==='object'||page==='sub')&&id===objectId))await loadObject(id);
}
async function decide(id,force){
 const item=outbox.find(x=>x.id===id);if(!item)return;
 if(force){item.entry.force=true;item.state='wait';delete item.twins;await saveEntry(item);draw();send()}
 else{await dropEntry(id);outbox=outbox.filter(x=>x!==item);draw()}
}

/* ---------- экраны ---------- */
function go(next,id=''){page=next;priceSearch='';if(next==='object'){objectId=id;objectTab='subs';openSubs=new Set();expenseSearch='';showClosed=false;openObject(id)}if(next==='journal'||next==='flow')loadJournal();if(next==='estimates')loadEstimates();if(next==='reports')openObject(report.objectId||(report.objectId=active()[0]?.id||''));draw();scrollTo(0,0)}
// Расшифровка цифры: какие строки её составили. Списки чеков лежат в объектах, поэтому догружаем их.
async function openDrill(key,id=''){
 drill={key,objectId:id};go('drill');
 if(key==='unpaid'||key==='due')for(const o of drillObjects())await openObject(o.id);
}
async function openObject(id){
 if(!id)return;
 if(!details[id]){const saved=await cacheGet('object:'+id);if(saved&&!details[id]){details[id]=saved;draw()}}
 return loadObject(id);
}
function draw(){
 const estimates=page==='oldestimate';
 $('#estimateView').classList.toggle('hidden',!estimates);view.classList.toggle('hidden',estimates);
 $$('[data-page]').forEach(a=>a.classList.toggle('active',a.dataset.page===page||(page==='object'||page==='sub')&&a.dataset.page==='objects'||['estimate','oldestimate'].includes(page)&&a.dataset.page==='estimates'||page==='drill'&&a.dataset.page===(drill.objectId?'objects':drill.key==='wages'?'people':'home')));
 if(estimates)return;
 const field=['expenseSearch','priceSearch','urgentWhy'].find(id=>document.activeElement?.id===id),typing=field?document.activeElement.selectionStart:null;
 view.innerHTML=notice()+outboxHtml()+({home:homeHtml,objects:objectsHtml,object:objectHtml,people:peopleHtml,reports:reportsHtml,drill:drillHtml,sub:subHtml,help:helpHtml,journal:journalHtml,flow:flowHtml,estimates:estimatesHtml,estimate:estimateHtml,materials:()=>pricesHtml('materials'),works:()=>pricesHtml('works')}[page])();
 if(field){const input=$('#'+field);input?.focus();input?.setSelectionRange(typing,typing)}
}
function stamp(source){return source?.updatedAt?`Данные на ${new Date(source.updatedAt).toLocaleString('ru-RU',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})}`:''}
// Красная: идёт обновление. Зелёная: цифры только что пришли из Google. Нет связи или Google не ответил: обычная серая.
const stampClass=source=>loading?'is-loading':live.has(source)&&!problem&&navigator.onLine?'is-fresh':'';
const svgIcon=body=>`<svg viewBox="0 0 24 24" aria-hidden="true">${body}</svg>`;
const ICONS={
 pdf:svgIcon('<rect x="1.5" y="3.5" width="21" height="17" rx="3.5"/><text x="12" y="15.3" text-anchor="middle">PDF</text>'),
 share:svgIcon('<path d="M12 15V2.5M7.8 6.5 12 2.5l4.2 4M8 10H5.5v11h13V10H16"/>'),
 refresh:svgIcon('<path d="M20 11a8 8 0 0 0-14.3-4L3.5 9.5M3.5 4.5v5h5M4 13a8 8 0 0 0 14.3 4l2.2-2.5M20.5 19.5v-5h-5"/>'),
};
const iconLabel=text=>`title="${text}" aria-label="${text}"`;
function head(title,source,extra=''){return `<div class="lg-head"><div><h1>${esc(title)}</h1><div class="meta lg-stamp ${stampClass(source)}">${loading?'Обновляю…':esc(stamp(source))}</div></div><div class="actions">${extra}<button class="secondary lg-icon" data-do="refresh" ${iconLabel('Обновить')} ${loading?'disabled':''}>${ICONS.refresh}</button></div></div>`}
function notice(){
 if(!connected())return '<div class="lg-note">Google Таблицы не подключены. <button data-do="settings">Открыть настройки</button></div>';
 if(problem==='bad-code')return '<div class="lg-note lg-note-red"><b>Код неверный.</b> Google не пускает к таблицам. <button data-do="settings">Ввести код заново</button></div>';
 if(problem==='old-script')return '<div class="lg-note">Для учёта нужно обновить скрипт Google. Сметы и журнал работают как раньше.</div>';
 if(!navigator.onLine)return '';
 if(problem)return '<div class="lg-note">Google не ответил, новых данных нет. <button data-do="refresh">Повторить</button> <button data-do="settings">Настройки</button></div>';
 return '';
}
function outboxHtml(){
 if(!outbox.length)return '';
 return `<section class="lg-card lg-outbox"><h2>Ещё не в таблице: ${outbox.length}</h2>${outbox.map(x=>{
  if(x.state==='wait')return `<div class="lg-row"><div>${esc(x.label)}<small>ждёт отправки</small></div><button class="secondary" data-do="drop" data-id="${x.id}">Удалить</button></div>`;
  const why=x.state==='twin'?`Похоже, уже внесено: ${x.twins.map(t=>`${t.where}, ${t.no}, ${dateText(t.date)}, ${t.supplier} ${t.what}, ${cash(t.sum)}`).map(esc).join('<br>')}`:esc(x.error);
  return `<div class="lg-row lg-ask"><div>${esc(x.label)}<small>${why}</small></div><div class="lg-buttons"><button class="secondary" data-do="drop" data-id="${x.id}">${x.state==='twin'?'Это повтор, удалить':'Удалить'}</button>${x.state==='twin'?`<button class="primary" data-do="force" data-id="${x.id}">Всё равно внести</button>`:''}</div></div>`}).join('')}</section>`;
}
// Плитка с ключом открывает расшифровку, без ключа это просто цифра.
const tiles=(list,id='')=>`<div class="lg-tiles">${list.map(([label,value,key,hint])=>{const body=`<span>${esc(label)}</span><strong>${value}</strong>${hint?`<small>${esc(hint)}</small>`:''}`;return key?`<button data-do="drill" data-key="${key}" data-id="${esc(id)}">${body}<i>›</i></button>`:`<article>${body}</article>`}).join('')}</div>`;
const emptyText=()=>`<div class="empty"><b>${loading?'Загружаю из Google…':'Данных пока нет'}</b><span>${loading?'':'Появятся после первой загрузки из таблиц.'}</span></div>`;

function homeHtml(){
 const list=active(),sum=label=>list.reduce((s,o)=>s+tile(o,label),0),owed=(people?.owed||[]).reduce((s,r)=>s+num(r.owed),0);
 const actions=[['expense','Чек'],['day','Рабочий день'],['payout','Выплата'],['income','Приход денег']];
 return head('Главная',overview)+urgentHtml()+`<h2 class="lg-title">Что внести</h2><div class="lg-quick">${actions.map(([k,t])=>`<button class="primary" data-do="add" data-kind="${k}">+ ${t}</button>`).join('')}</div>`+planHtml()+
  (overview?'<h2 class="lg-title">Деньги сейчас. Нажмите на цифру, чтобы увидеть, из чего она</h2>'+tiles([['Вложено ваших денег',cash(sum('Вложено')),'invested','потрачено больше, чем получено'],['Должны заказчики',cash(sum('Должен заказчик')+sum('Заказчик вернёт')),'due','по утверждённым сметам и покупкам'],['Не оплачено поставщикам',cash(sum('Не оплачено поставщикам')),'unpaid','материалы и подрядчики'],['К выплате рабочим',people?cash(owed):'…','wages',people?`за дни с ${dateText(people.since)}`:'']])+'<h2 class="lg-title">Объекты</h2>'+list.map(objectCard).join(''):emptyText());
}
/* ---------- срочное ---------- */
// Работы лежат в «Работах» объектов, закупки и личные дела на вкладке «Срочное» общего учёта: заказчик их не видит. Отметка видна сразу, в таблицу уходит как любая запись.
const urgent={tab:'works',open:'',picking:false,date:'',why:''},UNDO_KEY='mesogi-urgent-undo',READY='сделано',ERRAND='дело';
const URGENT_TEXT={
 works:{tab:'Работы',done:'Выполнено',not:'Не выполнено',late:'Не сделано в срок',ready:'Сделано сегодня',why:'Почему не сделано (можно не писать)',add:'Срочная работа',none:'Срочных работ нет.'},
 buys:{tab:'Закупки',done:'Куплено',not:'Не куплено',late:'Не куплено в срок',ready:'Куплено сегодня',why:'Почему не куплено (можно не писать)',add:'Срочная закупка',none:'Срочных закупок нет.'},
};
const taskName=name=>String(name||'').replace(/^ЗАДАНИЕ[^:]{0,20}:\s*/,'').replace(/^./,c=>c.toUpperCase());
const isFinished=x=>x.kind==='works'?x.status==='Выполнено':x.state===READY;
function applyMark(row,entry){
 const works=row.kind==='works';
 if(entry.act==='done')Object.assign(row,works?{status:'Выполнено',done:1}:{state:READY},{end:entry.today});
 if(entry.act==='undo')Object.assign(row,works?{status:entry.status,done:entry.done}:{state:'открыто'},{end:''});
 if(entry.act==='move')Object.assign(row,{due:entry.due,moves:num(row.moves)+1},entry.why?{why:entry.why}:{});
 if(entry.act==='drop')row.due='';
}
const markOf=(x,entry)=>x.kind==='works'?entry.objectId===x.objectId&&String(entry.no)===String(x.no)&&entry.was===x.name:entry.buyId===x.id;
const markable=item=>['markWork','markBuy'].includes(item.action);
const urgentItems=()=>(people?.buys||[]).map(b=>Object.assign(b,{kind:b.type===ERRAND?'errands':'buys',objectId:objects().find(o=>o.title===b.object)?.id||''}));
const urgentRaw=tab=>tab==='buys'?urgentItems().filter(b=>b.kind==='buys'):[...objects().flatMap(o=>(o.urgent||[]).map(w=>Object.assign(w,{kind:'works',objectId:o.id,object:o.title}))),...urgentItems().filter(b=>b.kind==='errands')];
function urgentRows(tab){
 return urgentRaw(tab).map(raw=>{
  const row={...raw,key:raw.kind==='works'?`${raw.objectId}:${raw.no}`:raw.id};
  outbox.filter(i=>i.state==='wait'&&markable(i)&&markOf(row,i.entry)).forEach(i=>applyMark(row,i.entry));
  if(row.kind==='buys'&&outbox.some(i=>i.state!=='bad'&&i.action==='addExpense'&&i.entry.buyId===row.id))row.receipt=row.receipt||'отправляется';
  return row;
 }).filter(x=>/^\d{4}-\d{2}-\d{2}$/.test(x.due)).sort((a,b)=>a.due.localeCompare(b.due));
}
// Запись ушла, а свежие данные ещё не пришли: переносим отметку в загруженную копию, иначе строка на миг вернётся.
function keepMark(item,data){
 if(markable(item)){const row=[...urgentRaw('works'),...urgentItems()].find(x=>markOf(x,item.entry));if(row)applyMark(row,item.entry)}
 if(item.action==='addExpense'&&item.entry.buyId){const row=urgentRaw('buys').find(x=>x.id===item.entry.buyId);if(row)row.receipt=data.no||'внесён'}
}
const shortDay=iso=>`${iso.slice(8)}.${iso.slice(5,7)}${iso.slice(0,4)===today().slice(0,4)?'':'.'+iso.slice(0,4)}`;
const nearDay=iso=>({[dayShift(today(),-1)]:'вчера',[today()]:'сегодня',[dayShift(today(),1)]:'завтра'})[iso];
const upper=s=>s.replace(/^./,c=>c.toUpperCase());
const times=n=>`${n} раз${n%10>1&&n%10<5&&(n%100<10||n%100>20)?'а':''}`;
function urgentHtml(){
 if(!overview?.objects.some(o=>o.urgent)||!people?.buys)return '';
 const lists={works:urgentRows('works'),buys:urgentRows('buys')},t=URGENT_TEXT[urgent.tab],all=lists[urgent.tab],now=today();
 const open=all.filter(x=>!isFinished(x)),late=open.filter(x=>x.due<now),ready=all.filter(x=>isFinished(x)&&x.end===now),days=[...new Set(open.filter(x=>x.due>=now).map(x=>x.due))];
 const day=(title,rows)=>`<p class="lg-plan-day">${title}</p>${rows.map(x=>urgentRow(x,t)).join('')}`;
 return `<h2 class="lg-title">Срочное</h2><div class="lg-tabs">${Object.entries(URGENT_TEXT).map(([k,v])=>`<button class="${urgent.tab===k?'active':''}" data-do="urgenttab" data-tab="${k}">${v.tab} · ${lists[k].filter(x=>!isFinished(x)).length}</button>`).join('')}</div><section class="lg-card lg-urgent">`+
  (late.length?day(t.late,late):'')+days.map(d=>day(`${nearDay(d)?upper(nearDay(d))+', ':''}${shortDay(d)}, ${weekday(d)}`,open.filter(x=>x.due===d))).join('')+(open.length?'':`<p class="meta">${t.none}</p>`)+
  (ready.length?`<p class="lg-plan-day">${t.ready}: ${ready.length}</p>${ready.map(readyRow).join('')}`:'')+
  `<button class="secondary lg-wide" data-do="urgentadd">+ ${t.add}</button></section>`;
}
const urgentTitle=x=>x.kind==='works'?taskName(x.name):[x.what,x.qty].filter(filled).join(', ');
const urgentPlace=x=>[x.object,x.sub,...(x.kind==='works'?[x.who&&(x.who==='Олег'?'делаете вы':`делает ${x.who}`)]:[num(x.approx)?`примерно ${cash(x.approx)}`:'',x.note])].filter(Boolean).join(' · ');
function urgentRow(x,t){
 const late=x.due<today(),button=(act,text,main)=>`<button class="${main?'primary':'secondary'}" data-do="${act}" data-key="${esc(x.key)}">${text}</button>`;
 return `<div class="lg-ur ${late?'lg-late':''}"><div><b>${esc(urgentTitle(x))}</b><small>${esc(urgentPlace(x))}</small>${late?`<em>Срок был ${nearDay(x.due)?nearDay(x.due)+', ':''}${shortDay(x.due)}</em>`:''}${num(x.moves)?`<em>Переносили ${times(x.moves)}${x.why?`: ${esc(x.why)}`:''}</em>`:''}</div>`+
  (urgent.open===x.key?`<div class="lg-move"><b>На какой день перенести?</b><div class="lg-two"><button class="secondary" data-do="urgentmove" data-days="1">Завтра</button><button class="secondary" data-do="urgentmove" data-days="2">Послезавтра</button></div>${urgent.picking?`<div class="lg-two"><input id="urgentDate" type="date" min="${today()}" value="${urgent.date}" aria-label="Новый срок"><button class="primary" data-do="urgentmove">Перенести</button></div>`:'<button class="secondary lg-wide" data-do="urgentpick">Другая дата</button>'}<input id="urgentWhy" value="${esc(urgent.why)}" placeholder="${t.why}" autocomplete="off"><div class="lg-two">${button('urgentdrop','Убрать из срочного')}${button('urgentnot','Закрыть')}</div></div>`
   :`<div class="lg-two">${button('urgentdone',t.done,true)}${button('urgentnot',t.not)}</div>`)+'</div>';
}
function readyRow(x){
 const back=`<button class="secondary" data-do="urgentundo" data-key="${esc(x.key)}">Вернуть</button>`,buy=x.kind==='buys';
 return `<div class="lg-ur lg-ready"><div>✓ ${esc(urgentTitle(x))}${buy?`<small>${esc(urgentPlace(x))} · ${x.receipt?`чек ${esc(x.receipt)}`:'чек ещё не внесён'}</small>`:''}</div>${buy&&!x.receipt?`<div class="lg-two"><button class="primary" data-do="urgentreceipt" data-key="${esc(x.key)}">+ Внести чек</button>${back}</div>`:back}</div>`;
}
const urgentUndo=()=>{try{return JSON.parse(localStorage.getItem(UNDO_KEY))||{}}catch(e){return {}}};
const findUrgent=key=>urgentRows(urgent.tab).find(x=>x.key===key);
function closeMove(){Object.assign(urgent,{open:'',picking:false,date:'',why:''})}
function mark(x,act,more,label){
 closeMove();
 const works=x.kind==='works',title=urgentTitle(x);
 return enqueue(works?'markWork':'markBuy',{...(works?{objectId:x.objectId,no:x.no,was:x.name}:{buyId:x.id}),act,...more},`${label}: ${title}`);
}
const urgentActions={
 urgenttab:d=>{urgent.tab=d.tab;closeMove();draw()},
 urgentdone:d=>{const x=findUrgent(d.key);if(x.kind==='works')localStorage.setItem(UNDO_KEY,JSON.stringify({...urgentUndo(),[x.key]:{status:x.status,done:x.done}}));mark(x,'done',{today:today()},URGENT_TEXT[urgent.tab].done)},
 urgentundo:d=>{const x=findUrgent(d.key);mark(x,'undo',x.kind==='works'?{status:'В работе',done:'',...urgentUndo()[x.key]}:{},'Возвращено в срочное')},
 urgentnot:d=>{const same=urgent.open===d.key;closeMove();if(!same)urgent.open=d.key;draw()},
 urgentpick:()=>{urgent.picking=true;urgent.date=dayShift(today(),3);draw()},
 urgentmove:d=>{const due=d.days?dayShift(today(),+d.days):urgent.date;if(!(due>=today()))return toast('Выберите день не раньше сегодняшнего');mark(findUrgent(urgent.open),'move',{due,why:urgent.why.trim()},`Перенесено на ${shortDay(due)}`)},
 urgentdrop:d=>{const x=findUrgent(d.key);if(confirm(x.kind==='works'?`Убрать из срочного: ${urgentTitle(x)}?\nСама работа останется в объекте.`:`Убрать совсем: ${urgentTitle(x)}?`))mark(x,'drop',{},'Убрано из срочного')},
 urgentreceipt:d=>{const x=findUrgent(d.key);openEntry('expense',{objectId:x.objectId,sub:x.sub,what:urgentTitle(x),buyId:x.id})},
 urgentadd:()=>urgent.tab==='works'?urgentWorkForm():urgentBuyForm(),
};
const placeFields=()=>{const list=active().filter(o=>!o.problem),last=localStorage.getItem('mesogi-last-object');return field('Объект',`<select name="objectId">${list.map(o=>`<option value="${esc(o.id)}" ${o.id===last?'selected':''}>${esc(o.title)}</option>`).join('')}</select>`)};
const subPick='<label id="subField">Подобъект<select name="sub" required></select></label>';
const dueField=label=>field(label,`<input name="due" type="date" min="${today()}" value="${dayShift(today(),1)}" required>`);
function urgentWorkForm(){
 const NEW='#new',OWN='#own',workers=Object.keys(people?.rates||{});
 openForm('Срочная работа',placeFields()+field('Работа','<select name="work"></select>')+`<label id="urgentName">Что сделать<input name="name" autocomplete="off"></label>`+subPick+`<div class="grid2 keep2">${dueField('Сделать до')}${`<label id="urgentWho">Кто делает<input name="who" list="whoHints" autocomplete="off"><datalist id="whoHints">${['Олег',...workers].map(w=>`<option value="${esc(w)}"></option>`).join('')}</datalist></label>`}</div>`,
  async v=>{
   const o=byObject(v.objectId),who=(v.who||'').trim();localStorage.setItem('mesogi-last-object',o.id);
   if(v.work===OWN){if(!v.name.trim())return toast('Напишите, что сделать');if(await enqueue('addBuy',{type:ERRAND,objectId:o.id,sub:'',what:v.name.trim(),due:v.due},`Дело до ${shortDay(v.due)}: ${v.name.trim()}`))closeModals();return}
   if(v.work===NEW){if(!v.name.trim())return toast('Напишите, что сделать');if(await enqueue('addWork',{objectId:o.id,sub:v.sub,name:v.name.trim(),status:'Не начато',due:v.due,who},`Срочная работа до ${shortDay(v.due)}: ${v.name.trim()}`))closeModals();return}
   const w=details[o.id].works.find(x=>x.row===+v.work);
   if(await enqueue('markWork',{objectId:o.id,no:w.no,was:w.name,act:'set',due:v.due,...(who?{who}:{})},`Срочная работа до ${shortDay(v.due)}: ${taskName(w.name)}`))closeModals();
  },'Добавить');
 const mine=form,object=entryBody.querySelector('[name=objectId]'),work=entryBody.querySelector('[name=work]'),sub=entryBody.querySelector('[name=sub]'),name=$('#urgentName');
 const toggle=()=>{const fresh=work.value===NEW,own=work.value===OWN;name.hidden=!fresh&&!own;name.querySelector('input').required=fresh||own;$('#subField').hidden=sub.disabled=!fresh;$('#urgentWho').hidden=own};
 const fill=()=>{
  const o=byObject(object.value),shut=o.subs.filter(s=>s.status==='закрыто').map(s=>s.name),was=work.value,due=new Set((o.urgent||[]).map(u=>String(u.no)));
  const left=(details[object.value]?.works||[]).filter(w=>!['Выполнено','Отменено'].includes(w.status)&&!shut.includes(w.sub)&&!due.has(String(w.no))),isTask=w=>taskName(w.name)!==upper(String(w.name));
  const group=(title,rows)=>rows.length?`<optgroup label="${esc(title)}">${rows.map(w=>`<option value="${w.row}">${esc(taskName(w.name))}</option>`).join('')}</optgroup>`:'';
  work.innerHTML=`<option value="${NEW}">+ Новая работа в объект</option><option value="${OWN}">+ Моё дело, заказчик не увидит</option>`+group('Задания',left.filter(isTask))+[...new Set(left.filter(w=>!isTask(w)).map(w=>w.sub))].map(s=>group(s,left.filter(w=>w.sub===s&&!isTask(w)))).join('');
  if([...work.options].some(x=>x.value===was))work.value=was;
  toggle();
 };
 const load=async()=>{fillSubs();fill();await openObject(object.value);if(form===mine)fill()};
 object.addEventListener('change',load);work.addEventListener('change',toggle);load();
}
function urgentBuyForm(){
 openForm('Срочная закупка',field('Что купить','<input name="what" required autocomplete="off">')+`<div class="grid2 keep2">${field('Количество','<input name="qty" autocomplete="off" placeholder="например, 17 шт">')}${field('Примерно, €','<input name="approx" inputmode="decimal" autocomplete="off">')}</div>`+dueField('Купить до')+placeFields()+subPick+field('Заметка','<input name="note" autocomplete="off" placeholder="магазин, модель">')+'<p class="meta">В расходы закупка не идёт. Деньги появятся, когда внесёте чек.</p>',
  async v=>{
   const o=byObject(v.objectId),what=v.what.trim();if(!what)return toast('Напишите, что купить');localStorage.setItem('mesogi-last-object',o.id);
   if(await enqueue('addBuy',{objectId:o.id,sub:v.sub,what,qty:v.qty.trim(),approx:round2(parseNum(v.approx)),note:v.note.trim(),due:v.due},`Срочная закупка до ${shortDay(v.due)}: ${what}`))closeModals();
  },'Добавить');
 fillSubs();
}
/* ---------- план на завтра ---------- */
const dayShift=(iso,n)=>{const d=new Date(iso+'T12:00');d.setDate(d.getDate()+n);return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`};
const plans=()=>{const busy=new Set(outbox.filter(x=>x.state!=='bad').map(x=>x.entry.planId).filter(Boolean));return (people?.plans||[]).filter(p=>!busy.has(p.id)).sort((a,b)=>String(a.date).localeCompare(String(b.date))||a.row-b.row)};
const planObject=p=>objects().find(o=>o.title===p.object);
function planHtml(){
 if(!overview||!people?.plans)return '';
 const list=plans(),dates=[...new Set(list.map(p=>p.date))],near={[today()]:'Сегодня',[dayShift(today(),1)]:'Завтра'};
 return `<h2 class="lg-title">План на завтра</h2><section class="lg-card lg-plan">${dates.map(date=>`<p class="lg-plan-day">${near[date]?near[date]+', ':''}${esc(dateText(date))}, ${weekday(date)}</p>`+list.filter(p=>p.date===date).map(p=>`<div class="lg-row"><div><b>${esc(p.worker)}</b> ${esc(p.what)}<small>${esc(p.object)} · ${esc(p.sub)} · ${qtyText(p.hours)} ч</small></div><div class="lg-buttons">${date<=today()?`<button class="primary" data-do="plandone" data-id="${esc(p.id)}">Отработан</button><button class="secondary" data-do="planedit" data-id="${esc(p.id)}">Изменить</button>`:''}<button class="secondary" data-do="plandrop" data-id="${esc(p.id)}">${date<=today()?'Не вышел':'Убрать'}</button></div></div>`).join('')).join('')||'<p class="meta">Пока никого. В расходы план не идёт, пока вы не отметите день отработанным.</p>'}<button class="secondary lg-wide" data-do="planadd">+ Запланировать день</button></section>`;
}
const planActions={
 planadd:()=>openEntry('day',{plan:true}),
 planedit:d=>{const p=plans().find(x=>x.id===d.id);openEntry('day',{planned:p,worker:p.worker,objectId:planObject(p)?.id,sub:p.sub,stage:p.stage})},
 plandone:d=>{const p=plans().find(x=>x.id===d.id),o=planObject(p);if(!o)return toast('Объект из плана не найден');enqueue('addDay',{worker:p.worker,date:p.date,hours:num(p.hours),objectId:o.id,sub:p.sub,what:p.what,...(p.stage?{stage:p.stage}:{}),planId:p.id},`День ${p.worker}, ${dateText(p.date)}, ${qtyText(p.hours)} ч, ${o.title}, ${p.sub}`)},
 plandrop:d=>{const p=plans().find(x=>x.id===d.id);if(confirm(`Убрать из плана: ${p.worker}, ${dateText(p.date)}, ${p.sub}?`))enqueue('cancelPlan',{planId:p.id},`Убран план ${p.worker}, ${dateText(p.date)}`)},
};
// Будущая дата в «Рабочем дне» значит план: в расходы такой день не идёт.
function markPlan(){
 if(form.kind!=='day')return;
 const plan=entryBody.querySelector('[name=date]').value>today();
 $('#entryTitle').textContent=plan?'План на день':'Рабочий день';$('#entrySubmit').textContent=plan?'Запланировать':'Внести';$('#planHint').hidden=!plan;
}
function objectCard(o){
 if(o.problem)return `<div class="lg-card"><h2>${esc(o.title)}</h2><p class="lg-bad">${esc(o.problem)}</p></div>`;
 const t=o.total||{},open=openSubsOf(o).length;
 return `<button class="lg-card lg-object" data-do="object" data-id="${esc(o.id)}"><h2>${esc(o.title)}</h2><div class="meta">${open?`открытых работ: ${open}`:'закрыт'}</div><dl><div><dt>Смета</dt><dd>${cash(t.estimate)}</dd></div><div><dt>Получено</dt><dd>${cash(t.received)}</dd></div><div><dt>Расход</dt><dd>${cash(t.cost)}</dd></div><div><dt>Вложено ваших</dt><dd>${cash(tile(o,'Вложено'))}</dd></div></dl></button>`;
}
function objectsHtml(){
 const archive=objects().filter(isArchive);
 return head('Объекты',overview,'<button class="primary" data-do="newobject">+ Новый объект</button>')+(overview?active().map(objectCard).join('')+(archive.length?`<h2 class="lg-title">Архив</h2>${archive.map(objectCard).join('')}`:''):emptyText());
}
const marginOf=s=>num(s.estimate)?num(s.profit)/num(s.estimate):null;
const tileKey=label=>label.startsWith('Вложено')?'invested':/^(Должен заказчик|Заказчик вернёт)/.test(label)?'due':label.startsWith('Не оплачено')?'unpaid':'';
function objectHtml(){
 const o=byObject(objectId);if(!o)return head('Объект')+emptyText();
 const full=details[objectId],tabs=[['subs','Работы'],['expenses','Чеки'],['days','Дни'],['money','Деньги']];
 return head(o.title,full,`<button class="primary" data-do="newestimate" data-id="${esc(o.id)}">+ Новая смета</button><button class="secondary" data-do="objestimates" data-id="${esc(o.id)}">Сметы</button><button class="secondary" data-do="report" data-id="${esc(o.id)}">Отчёт</button>`)+
  tiles((o.tiles||[]).filter(t=>t.value).map(t=>[t.label.replace(/, €$/,''),cash(t.value),tileKey(t.label)]),o.id)+
  `<div class="lg-tabs">${tabs.map(([k,t])=>`<button class="${objectTab===k?'active':''}" data-do="tab" data-tab="${k}">${t}</button>`).join('')}</div>`+
  (objectTab==='subs'?subsHtml(o,full):full?({expenses:expensesHtml,days:daysHtml,money:moneyHtml}[objectTab])(full):emptyText());
}
// Одна работа целиком: из чего сложился её расход. «Назад» ведёт туда, откуда открыли.
function openSub(id,i){const s=byObject(id)?.subs[i];if(!s)return;subBack=['drill','journal','flow','reports'].includes(page)?page:'object';objectId=id;subName=s.name;openSubs=new Set([s.name]);go('sub');openObject(id)}
function subHtml(){
 const o=byObject(objectId),i=o?o.subs.findIndex(s=>s.name===subName):-1;if(i<0)return head('Работа')+emptyText();
 const s=o.subs[i],full=details[objectId],mine=rows=>recent(rows.filter(x=>x.sub===s.name)),sum=rows=>round2(rows.reduce((a,x)=>a+num(x.sum),0));
 const back=`<button class="lg-back" data-do="${{journal:'openjournal',flow:'openflow'}[subBack]||subBack}" data-key="${esc(drill.key)}" data-id="${esc(subBack==='drill'?drill.objectId:o.id)}">← ${esc(subBack==='drill'?DRILLS[drill.key][0]:subBack==='journal'?'Табель':subBack==='flow'?'Ход работ':subBack==='reports'?'Отчёты':o.title)}</button>`;
 const part=(title,rows,make)=>rows.length?`<h2 class="lg-title">${title}<span>${cash(sum(rows))}</span></h2>${rowsHtml(rows,make)}`:'';
 let paper='',lists=`<p class="meta">${loading?'Загружаю чеки и дни…':'Чеки и дни появятся, когда будет связь.'}</p>`;
 if(full){
  const buys=mine(full.expenses),days=mine(full.days),income=mine(full.income),rest=round2(num(s.cost)-sum(buys)-sum(days));
  if(buys.length||days.length||Math.abs(rest)>.01)paper=costPaper(o,s,buys,days,rest);
  lists=part('Чеки и подрядчики',buys,x=>expenseRow(x,o.id))+part('Дни рабочих',days,dayRow)+
   (Math.abs(rest)>.01?`<section class="lg-card">${drillRow('Остальной расход','посчитан в таблице, без отдельной строки',rest)}</section>`:'')+part('Получено от заказчика',income,incomeRow);
 }
 return back+head(s.name,full||overview,paper?pdfHtml(o.id,paper,`Расходы, ${s.name}`):'')+(paper?`<div id="pdfNote">${pdfNote(o.id)}</div>`:'')+`<p class="meta">Объект: ${esc(o.title)}</p>`+subCard(s,i,full,true)+(full?stagesHtml(o,s,full):'')+lists;
}
function subsHtml(o,full){
 // Сначала то, что в работе. Закрытые открываются кнопкой внизу.
 const all=o.subs.map((s,i)=>[s,i]),closed=all.filter(([s])=>s.status==='закрыто'),current=all.filter(([s])=>s.status!=='закрыто'),folded=current.length&&closed.length;
 return [...current,...(folded&&!showClosed?[]:closed)].map(([s,i])=>subCard(s,i,full)).join('')+(folded?`<button class="secondary lg-wide" data-do="closed">${showClosed?'Скрыть закрытые':`Показать закрытые: ${closed.length}`}</button>`:'');
}
function subCard(s,i,full,single){
  const open=single||openSubs.has(s.name),margin=marginOf(s),works=(full?.works||[]).filter(w=>w.sub===s.name);
  const estimate=num(s.estimate)?cash(s.estimate):num(s.draft)?`черновик ${cash(s.draft)}`:'нет сметы';
  return `<section class="lg-card lg-sub">${single?`<small class="lg-status ${s.status==='закрыто'?'closed':''}">${esc(s.status)}</small>`:`<button class="lg-subhead" data-do="sub" data-i="${i}" aria-expanded="${open}"><span><b>${esc(s.name)}</b><small class="lg-status ${s.status==='закрыто'?'closed':''}">${esc(s.status)}</small></span><i>${open?'−':'+'}</i></button>`}
  <dl><div><dt>Смета</dt><dd>${estimate}</dd></div><div><dt>Получено</dt><dd>${cash(s.received)}</dd></div><div><dt>Расход</dt><dd>${single||!num(s.cost)?cash(s.cost):`<button class="lg-cost" data-do="opensub" data-id="${esc(objectId)}" data-i="${i}">${cash(s.cost)}</button>`}</dd></div><div><dt>Прибыль</dt><dd>${margin===null?'–':`${cash(s.profit)}, ${pct(margin)}`}</dd></div></dl>
  ${open?`<div class="lg-more"><p>Рабочие ${cash(s.labour)} · Подрядчики ${cash(s.contractors)} · Материалы ${cash(s.materials)}</p>${s.note?`<p class="meta">${esc(s.note)}</p>`:''}
   ${works.map(w=>`<button class="lg-work" data-do="work" data-row="${w.row}" ${s.status==='закрыто'?'disabled':''}><span>${esc(w.name)}<small>${typeof w.qty==='number'?`${qtyText(w.qty)} ${esc(w.unit)} × ${cash(w.price)}`:'цена не назначена'}</small></span><span class="r">${priced(w)?cash(w.sum):'–'}<small>${esc(w.status)}${typeof w.done==='number'?`, ${pct(w.done)}`:''}</small></span></button>`).join('')||(full?'<p class="meta">Работ нет</p>':'<p class="meta">Загружаю…</p>')}
   ${s.status==='закрыто'?'':`<div class="lg-buttons"><button class="primary" data-do="subestimate" data-id="${esc(objectId)}" data-i="${i}">${num(s.estimate)||draftsOf(byObject(objectId),s.name).length?'Смета':'Создать смету'}</button><button class="secondary" data-do="add" data-kind="work" data-sub="${i}">+ Работа</button><button class="secondary" data-do="add" data-kind="expense" data-sub="${i}">+ Чек</button><button class="secondary" data-do="add" data-kind="day" data-sub="${i}">+ День</button></div>`}${single?'':`<button class="secondary lg-wide" data-do="opensub" data-id="${esc(objectId)}" data-i="${i}">Чеки и дни этой работы</button>`}</div>`:''}</section>`;
}
const recent=rows=>[...rows].sort((a,b)=>String(b.date).localeCompare(String(a.date))||b.row-a.row);
function rowsHtml(list,make,limit=60){return list.length?`<section class="lg-card">${list.slice(0,limit).map(make).join('')}${list.length>limit?`<p class="meta">Показаны последние ${limit} из ${list.length}</p>`:''}</section>`:'<div class="empty"><b>Записей нет</b></div>'}
const expenseRow=(x,id)=>`<div class="lg-row"><div><b>${esc(x.supplier||x.type)}</b> ${esc(x.what)}<small>${esc(x.no)} · ${esc(dateText(x.date))} · ${esc(x.sub)} · ${esc(x.type)}</small></div><div class="r">${cash(x.sum)}${x.paid==='нет'?`<button class="secondary" data-do="paid" data-object="${esc(id)}" data-row="${x.row}">Оплачено</button>`:''}</div></div>`;
function expensesHtml(o){
 const line=x=>expenseRow(x,o.id);
 const q=expenseSearch.trim().toLowerCase(),unpaid=o.expenses.filter(x=>x.paid==='нет');
 const list=recent(o.expenses).filter(x=>!q||[x.no,x.sub,x.supplier,x.what,x.source,String(x.sum).replace('.',',')].join(' ').toLowerCase().includes(q));
 return (unpaid.length&&!q?`<h2 class="lg-title">Не оплачено</h2>${rowsHtml(unpaid,line)}<h2 class="lg-title">Все чеки</h2>`:'')+`<input id="expenseSearch" class="lg-search" placeholder="Поиск: магазин, материал, сумма, номер" value="${esc(expenseSearch)}">`+rowsHtml(list,line);
}
const dayRow=x=>`<div class="lg-row"><div><b>${esc(x.worker)}</b> ${esc(x.what)}<small>${esc(dateText(x.date))} · ${esc(x.sub)}</small></div><div class="r">${cash(x.sum)}<small>${qtyText(x.days)} дн.</small></div></div>`;
function daysHtml(o){return rowsHtml(recent(o.days),dayRow)}
const incomeRow=x=>`<div class="lg-row"><div><b>${esc(x.sub)}</b> ${esc(x.what)}<small>${esc(dateText(x.date))} · ${esc(x.from)}</small></div><div class="r">${cash(x.sum)}</div></div>`;
function moneyHtml(o){
 return `<h2 class="lg-title">Получено</h2>`+rowsHtml(recent(o.income),incomeRow)+
  (o.clientBuys.length?`<h2 class="lg-title">Куплено за заказчика</h2>`+rowsHtml(recent(o.clientBuys),x=>`<div class="lg-row"><div><b>${esc(x.supplier)}</b> ${esc(x.what)}<small>${esc(dateText(x.date))}</small></div><div class="r">${typeof x.returned==='number'?`${cash(x.returned)}<small>вернул</small>`:cash(x.sum)}</div></div>`):'')+
  (o.split.length?`<h2 class="lg-title">Раздел с КБ</h2><section class="lg-card">${o.split.map(x=>`<div class="lg-row"><div>${esc(x.label.replace(/, €$/,''))}</div><div class="r">${cash(x.value)}</div></div>`).join('')}</section>`:'');
}
function peopleHtml(){
 if(!people)return head('Рабочие и выплаты')+emptyText();
 const owed=people.owed.filter(r=>num(r.owed)||num(r.daysCount));
 return head('Рабочие и выплаты',people,'<button class="primary" data-do="add" data-kind="day">+ День</button><button class="primary" data-do="add" data-kind="payout">+ Выплата</button>')+
  `<h2 class="lg-title">К выплате, считая с ${esc(dateText(people.since))}</h2>`+rowsHtml(owed,r=>`<div class="lg-row"><div><b>${esc(r.worker)}</b><small>${qtyText(r.daysCount)} дн., начислено ${cash(r.earned)}, выплачено ${cash(r.paidOut)}</small></div><div class="r"><b>${cash(r.owed)}</b></div></div>`)+
  (people.payouts.length?`<h2 class="lg-title">Выплаты</h2>`+rowsHtml(recent(people.payouts),r=>`<div class="lg-row"><div><b>${esc(r.worker)}</b><small>${esc(dateText(r.date))} · ${esc(r.period)} · подпись: ${esc(r.signed||'нет')}</small></div><div class="r">${cash(r.sum)}</div></div>`):'')+
  `<h2 class="lg-title">Последние дни</h2>`+rowsHtml(people.timesheet,r=>`<div class="lg-row"><div><b>${esc(r.worker)}</b> ${esc(r.what)}<small>${esc(dateText(r.date))} · ${esc(r.object===r.sub?r.sub:`${r.object}, ${r.sub}`)}</small></div><div class="r">${cash(r.sum)}<small>${qtyText(r.hours)} ч</small></div></div>`);
}

/* ---------- расшифровка цифр ---------- */
const drillObjects=()=>drill.objectId?[byObject(drill.objectId)].filter(Boolean):active().filter(o=>!o.problem);
const DRILLS={
 invested:['Вложено ваших денег','Работы, на которые потрачено больше, чем за них получено. Разница пока ваша.'],
 due:['Должны заказчики','Работы с утверждённой сметой, оплаченные не полностью, и покупки, которые заказчик ещё не вернул. Работы без утверждённой цены сюда не попадают.'],
 unpaid:['Не оплачено поставщикам','Чеки и счета с отметкой «не оплачено». Оплатили, нажмите «Оплачено».'],
 wages:['К выплате рабочим','Начислено за дни минус записанные выплаты.']
};
// link: куда ведёт строка. С кнопкой справа нажимается только текст, без неё вся строка.
const drillRow=(title,small,value,act='',link='')=>{const text=`<b>${esc(title)}</b><small>${esc(small)}</small>`,sum=`<b>${cash(value)}</b>`;
 if(!link)return `<div class="lg-row"><div>${text}</div><div class="r">${sum}${act}</div></div>`;
 return act?`<div class="lg-row"><button class="lg-link" ${link}>${text}</button><div class="r">${sum}${act}</div></div>`:`<button class="lg-row lg-link" ${link}><div>${text}</div><div class="r">${sum}</div><i>›</i></button>`};
const subLink=(o,name)=>{const i=o.subs.findIndex(s=>s.name===name);return i<0?'':`data-do="opensub" data-id="${esc(o.id)}" data-i="${i}"`};
function drillHtml(){
 const [title,about]=DRILLS[drill.key],wages=drill.key==='wages';
 const back=`<button class="lg-back" data-do="${drill.objectId?'object':'home'}" data-id="${esc(drill.objectId)}">← ${drill.objectId?esc(byObject(drill.objectId)?.title):'Главная'}</button>`;
 if(wages?!people:!overview)return back+head(title)+emptyText();
 const parts=wages?[wagesPart()]:drillObjects().map(drillPart).filter(x=>x.total||x.rows.length),total=round2(parts.reduce((s,x)=>s+x.total,0));
 return back+head(title,wages?people:overview)+`<section class="lg-card lg-total"><strong>${cash(total)}</strong><p>${esc(about)}</p></section>`+
  parts.map(x=>`${x.title?`<h2 class="lg-title">${esc(x.title)}<span>${cash(x.total)}</span></h2>`:''}<section class="lg-card">${x.rows.join('')}</section>`).join('')+(parts.some(x=>x.rows.length)?'':'<div class="empty"><b>Ничего нет, всё закрыто</b></div>');
}
function drillPart(o){
 const full=details[o.id],total=drill.key==='invested'?tile(o,'Вложено'):drill.key==='due'?round2(tile(o,'Должен заказчик')+tile(o,'Заказчик вернёт')):tile(o,'Не оплачено поставщикам');
 let rows=[],shown=0;const add=(value,html)=>{shown+=value;rows.push(html)};
 if(drill.key==='invested')[...o.subs].filter(s=>num(s.invested)>0).sort((a,b)=>b.invested-a.invested).forEach(s=>add(s.invested,drillRow(s.name,`потрачено ${cash(s.cost)}, получено ${cash(s.received)}`,s.invested,'',subLink(o,s.name))));
 if(drill.key==='due'){
  o.subs.filter(s=>num(s.due)>0).sort((a,b)=>b.due-a.due).forEach(s=>add(s.due,drillRow(s.name,`смета ${cash(s.estimate)}, получено ${cash(s.received)}`,s.due,'',subLink(o,s.name))));
  const back=tile(o,'Заказчик вернёт');if(back)add(back,drillRow('Покупки за заказчика','ваши деньги, он возвращает один к одному',back,'',`data-do="buys" data-id="${esc(o.id)}"`));
 }
 if(drill.key==='unpaid')(full?recent(full.expenses.filter(x=>x.paid==='нет')):[]).forEach(x=>add(num(x.sum),drillRow([x.supplier||x.type,x.what].filter(Boolean).join(', '),`${x.no} · ${dateText(x.date)} · ${x.sub}`,x.sum,`<button class="secondary" data-do="paid" data-object="${esc(o.id)}" data-row="${x.row}">Оплачено</button>`,subLink(o,x.sub))));
 const rest=round2(total-shown);
 if(drill.key==='unpaid'&&!full)rows=[`<p class="meta">${loading?'Загружаю список…':'Список появится, когда будет связь.'}</p>`];
 else if(Math.abs(rest)>.01)rows.push(drillRow('Остальное','посчитано в таблице, без отдельной строки',rest));
 return{title:drill.objectId?'':o.title,total,rows};
}
function wagesPart(){
 const owed=people.owed.filter(r=>num(r.owed)).sort((a,b)=>b.owed-a.owed);
 return{title:'',total:round2(owed.reduce((s,r)=>s+num(r.owed),0)),rows:owed.map(r=>{
  const days=people.timesheet.filter(d=>d.worker===r.worker&&d.date>=people.since).map(d=>`${dateText(d.date).slice(0,5)}: ${d.sub}, ${cash(d.sum)}`);
  return drillRow(r.worker,`${qtyText(r.daysCount)} дн., начислено ${cash(r.earned)}, выплачено ${cash(r.paidOut)}`,r.owed,num(r.owed)>0?`<button class="secondary" data-do="add" data-kind="payout" data-worker="${esc(r.worker)}" data-sum="${r.owed}">Выплатить</button>`:'').replace('</small></div>',`</small>${days.map(d=>`<small>${esc(d)}</small>`).join('')}</div>`)})};
}

/* ---------- табель ---------- */
// Своих записей у табеля нет: дни берутся из «Рабочего дня». Готовность самих работ живёт на странице «Ход работ».
const journal={objectId:'',days:14};
const journalObjects=()=>active().filter(o=>!o.problem&&(!journal.objectId||o.id===journal.objectId));
async function loadJournal(){for(const o of journalObjects())await openObject(o.id)}
const weekday=iso=>{const d=new Date(iso+'T12:00');return isNaN(d)?'':d.toLocaleDateString('ru-RU',{weekday:'long'})};
function objectPage(title,button,body){
 const list=journalObjects(),ready=list.filter(o=>details[o.id]),missing=list.length-ready.length;
 return head(title,ready.length?details[ready[0].id]:overview,button)+
  `<select id="journalObject" class="lg-search" aria-label="Объект"><option value="">Все объекты</option>${active().filter(o=>!o.problem).map(o=>`<option value="${esc(o.id)}" ${o.id===journal.objectId?'selected':''}>${esc(o.title)}</option>`).join('')}</select>`+
  (missing?`<p class="meta">${loading?'Загружаю объекты…':'Часть объектов ещё не загружена.'}</p>`:'')+(ready.length?body(ready):emptyText());
}
const journalHtml=()=>objectPage('Табель','<button class="primary" data-do="add" data-kind="day">+ День</button>',journalDays);
function journalDays(list){
 const dates=new Map(),undated=[];
 list.forEach(o=>details[o.id].days.forEach(x=>{const row={...x,o};if(!/^\d{4}-/.test(x.date||''))return undated.push(row);if(!dates.has(x.date))dates.set(x.date,[]);dates.get(x.date).push(row)}));
 const all=[...dates].sort((a,b)=>b[0].localeCompare(a[0])),shown=all.slice(0,journal.days);
 if(!all.length)return '<div class="empty"><b>Рабочих дней ещё нет</b><span>Внесите первый кнопкой «+ День».</span></div>';
 const line=x=>{const link=subLink(x.o,x.sub);return `<button class="lg-row lg-link" ${link||'disabled'}><div><b>${esc(x.worker)}</b> ${esc(x.what)}<small>${esc(x.o.title)} · ${esc(x.sub)}</small></div><div class="r">${qtyText(x.days)} дн.<small>${cash(x.sum)}</small></div></button>`};
 return shown.map(([date,rows])=>`<h2 class="lg-title">${esc(dateText(date))}, ${weekday(date)}<span>${qtyText(rows.reduce((s,x)=>s+num(x.days),0))} дн.</span></h2><section class="lg-card">${rows.map(line).join('')}</section>`).join('')+
  (all.length>shown.length?`<button class="secondary lg-wide" data-do="moredays">Показать раньше</button>`:undated.length?`<h2 class="lg-title">Без даты<span>${undated.length}</span></h2>${rowsHtml(undated,line)}`:'');
}

/* ---------- ход работ ---------- */
const openFlow=new Set();
const daysWord=n=>`${n} ${n%10===1&&n%100!==11?'день':n%10>1&&n%10<5&&(n%100<10||n%100>20)?'дня':'дней'}`;
const isoDay=x=>/^\d{4}-\d{2}-\d{2}$/.test(x||''),span=(from,to)=>Math.round((Date.parse(to)-Date.parse(from))/86400000)+1;
const manDays=rows=>round2(rows.reduce((a,x)=>a+num(x.days),0));
// Сколько заняла работа: по календарю от первого до последнего дня и отдельно в человеко-днях.
function workTime(full,name,finished){
 const days=full.days.filter(d=>d.sub===name),stages=stagesOf(full,name).map(s=>stageInfo(s,days)),dates=[...days.map(d=>d.date),...stages.flatMap(s=>[s.from,s.to])].filter(isoDay).sort();
 if(!dates.length)return '';
 const from=dates[0],to=finished||dates.at(-1)>today()?dates.at(-1):today(),man=manDays(days);
 return `<b>${daysWord(span(from,to))}</b> по календарю, с ${shortDay(from)}${finished?` по ${shortDay(to)}`:''}${man?` · <b>${qtyText(man)}</b> чел.-дн.`:''}`;
}
const FLOW=[['now','В работе'],['unpaid','Выполнено, но не оплачено'],['next','Не начато'],['paid','Выполнено и оплачено, можно закрыть']];
function flowOf(full,s){
 const works=full.works.filter(w=>w.sub===s.name&&w.status!=='Отменено'),ready=works.filter(w=>w.status==='Выполнено').length;
 const started=ready||works.some(w=>w.status!=='Не начато')||full.days.some(d=>d.sub===s.name)||stagesOf(full,s.name).some(x=>x.state!=='не начат');
 const kind=works.length&&ready===works.length?(num(s.estimate)&&!(num(s.due)>0)?'paid':'unpaid'):started?'now':'next';
 const pay=num(s.due)>0?`заказчик должен ${cash(s.due)}`:num(s.estimate)?'оплачено':[num(s.draft)?`цена не утверждена, черновик ${cash(s.draft)}`:'цена не утверждена',num(s.received)?`аванс ${cash(s.received)}`:''].filter(Boolean).join(', ');
 return{s,works,ready,kind,pay};
}
const flowHtml=()=>objectPage('Ход работ','<button class="primary" data-do="ideaadd">+ В планы</button>',list=>list.map(o=>{
 const full=details[o.id],all=openSubsOf(o).map(s=>flowOf(full,s)),ideas=full.ideas;
 return `<h2 class="lg-flow">${esc(o.title)}</h2>`+FLOW.map(([kind,title])=>{const rows=all.filter(x=>x.kind===kind);return rows.length?`<h2 class="lg-title">${title}<span>${rows.length}</span></h2><section class="lg-card">${rows.map(x=>flowRow(o,full,x)).join('')}</section>`:''}).join('')+(all.length?'':'<p class="meta">Открытых работ нет</p>')+
  (ideas?.length?`<h2 class="lg-title">В планах<span>${ideas.length}</span></h2><section class="lg-card">${ideas.map(x=>ideaRow(o,x)).join('')}</section>`:'');
}).join(''));
function flowRow(o,full,{s,works,ready,kind,pay}){
 const key=o.id+'|'+s.name,open=openFlow.has(key),time=workTime(full,s.name,['unpaid','paid'].includes(kind)),stages=stagesOf(full,s.name),passed=stages.filter(x=>x.state==='готово').length;
 const row=w=>`<button class="lg-row lg-link" data-do="progress" data-id="${esc(o.id)}" data-row="${w.row}"><div>${esc(taskName(w.name))}<small>${[typeof w.qty==='number'?`${qtyText(w.qty)} ${w.unit}`:'',w.status].filter(Boolean).map(esc).join(' · ')}</small></div><div class="r">${typeof w.done==='number'||w.status==='Выполнено'?pct(doneShare(w)):''}</div><i>›</i></button>`;
 return `<div class="lg-step"><button class="lg-row lg-link" data-do="flowsub" data-key="${esc(key)}" aria-expanded="${open}"><div><b>${esc(s.name)}</b><small>${[works.length?`готово ${ready} из ${works.length}`:'работы ещё не внесены',stages.length?`этапов ${passed} из ${stages.length}`:'',pay].filter(Boolean).map(esc).join(' · ')}</small>${time?`<small>${time}</small>`:''}</div><i>${open?'−':'+'}</i></button>`+
  (open?`<div class="lg-inside">${works.map(row).join('')}<button class="secondary lg-wide" data-do="opensub" data-id="${esc(o.id)}" data-i="${o.subs.indexOf(s)}">График, чеки и дни</button></div>`:'')+'</div>';
}

/* ---------- график одной работы ---------- */
const STAGE_STATES=['не начат','идёт','готово'];
const stagesOf=(full,name)=>(full.stages||[]).filter(s=>s.sub===name);
// Начало и конец берём из отметки, а если её нет, из дней рабочих на этом этапе.
function stageInfo(stage,days){
 const mine=days.filter(d=>d.sub===stage.sub&&d.stage===stage.name),dates=mine.map(d=>d.date).filter(isoDay).sort(),state=stage.state==='не начат'&&dates.length?'идёт':stage.state;
 const from=[stage.start,dates[0]].filter(isoDay).sort()[0]||'',to=state==='готово'?(isoDay(stage.end)?stage.end:dates.at(-1)||from):state==='идёт'?today():'';
 return{...stage,state,from,to,man:manDays(mine)};
}
function stagesHtml(o,s,full){
 if(!full.stages)return '';
 const list=stagesOf(full,s.name).map(x=>stageInfo(x,full.days)),shut=s.status==='закрыто',ready=list.filter(x=>x.state==='готово').length,known=list.filter(x=>x.from),start=known.map(x=>x.from).sort()[0],end=known.map(x=>x.to).sort().at(-1),total=start?span(start,end):0,time=workTime(full,s.name,shut||list.length>0&&ready===list.length);
 const bar=x=>`<span class="lg-bar">${x.from?`<u style="left:${(span(start,x.from)-1)/total*100}%;width:${span(x.from,x.to)/total*100}%"></u>`:''}</span>`;
 const when=x=>[x.state==='не начат'||!x.from?(x.state==='не начат'?'не начат':'дата не указана'):x.state==='идёт'?`${shortDay(x.from)}, идёт ${span(x.from,x.to)}-й день`:x.from===x.to?shortDay(x.from):`${shortDay(x.from)} – ${shortDay(x.to)}`,x.man?`${qtyText(x.man)} чел.-дн.`:''].filter(Boolean).join(' · ');
 const row=(x,i)=>`<button class="lg-row lg-link lg-stage ${{'готово':'is-ready','идёт':'is-now'}[x.state]||''}" data-do="stage" data-key="${esc(x.id)}" ${shut?'disabled':''}><b>${x.state==='готово'?'✓':i+1}</b><div>${esc(x.name)}<small>${when(x)}</small></div>${bar(x)}<em>${x.state}</em></button>`;
 return `<h2 class="lg-title">График${list.length?`<span>${ready} из ${list.length}</span>`:''}</h2><section class="lg-card">${time?`<p class="lg-time">${time}</p>`:''}${list.map(row).join('')||'<p class="meta">Этапов ещё нет. Напишите их по порядку, и будет видно, что готово и сколько занял каждый.</p>'}${shut?'':`<div class="lg-buttons"><button class="secondary" data-do="stagesedit">${list.length?'Изменить этапы':'Написать этапы'}</button><button class="secondary" data-do="stagescopy">Взять этапы из другой работы</button></div>`}</section>`;
}
// Строка с прежним названием это прежний этап. Если число строк не изменилось, новое название на том же месте считаем переименованием.
function matchStages(old,names){
 const left=old.filter(s=>!names.includes(s.name)),same=old.length===names.length;
 return names.map((name,i)=>{const was=old.find(s=>s.name===name)||(same&&left.includes(old[i])?old[i]:null);return was?{id:was.id,name}:{name}});
}
const stageLines=text=>text.split('\n').map(x=>x.replace(/^\s*\d+[.)]\s*/,'').trim()).filter(Boolean);
function stagesForm(names){
 const o=byObject(objectId),sub=subName,full=details[objectId],old=stagesOf(full,sub);
 openForm('Этапы по порядку',`<p class="meta">${esc(sub)}</p>`+field('Каждый этап с новой строки',`<textarea name="stages" rows="12">${esc((names||old.map(s=>s.name)).join('\n'))}</textarea>`)+'<p class="meta">Чтобы поменять порядок, переставьте строки. Дни и отметки останутся у своих этапов.</p>',
  async v=>{
   const list=stageLines(v.stages),stages=matchStages(old,list);
   if(new Set(list.map(x=>x.toLowerCase())).size<list.length)return toast('Два этапа называются одинаково');
   const gone=old.filter(s=>!stages.some(x=>x.id===s.id)&&stageInfo(s,full.days).state!=='не начат');
   if(!list.length&&!old.length)return toast('Напишите хотя бы один этап');
   if(gone.length&&!confirm(`Убрать начатые этапы: ${gone.map(s=>s.name).join(', ')}?\nДни рабочих останутся.`))return;
   if(await enqueue('saveStages',{objectId:o.id,sub,stages},`Этапы, ${sub}: ${list.length}`))closeModals();
  });
}
const flowActions={
 openflow:()=>go('flow'),
 flowsub:d=>{openFlow.has(d.key)?openFlow.delete(d.key):openFlow.add(d.key);draw()},
 stagesedit:()=>stagesForm(),
 stagescopy:()=>{
  const sources=Object.entries(details).filter(([id])=>byObject(id)).flatMap(([id,full])=>[...new Set((full.stages||[]).map(s=>s.sub))].filter(n=>id!==objectId||n!==subName).map(n=>[byObject(id).title,n,stagesOf(full,n).map(s=>s.name)]));
  if(!sources.length)return toast('В других работах этапов ещё нет');
  openForm('Взять этапы из другой работы',field('Работа',`<select name="from">${sources.map(([t,n,l],i)=>`<option value="${i}">${esc(n)}, ${esc(t)}, этапов ${l.length}</option>`).join('')}</select>`)+'<p class="meta">Список откроется для правки. Прежние этапы этой работы останутся сверху.</p>',async v=>{const mine=stagesOf(details[objectId],subName).map(s=>s.name);stagesForm([...new Set([...mine,...sources[+v.from][2]])])},'Дальше');
 },
 stage:d=>{
  const id=objectId,s=details[id].stages.find(x=>x.id===d.key),x=stageInfo(s,details[id].days);
  openForm('Этап',`<p><b>${esc(x.name)}</b></p>`+field('Состояние',`<select name="state">${STAGE_STATES.map(t=>`<option ${t===x.state?'selected':''}>${t}</option>`).join('')}</select>`)+`<div class="grid2 keep2"><label id="stageStart">Начали<input name="start" type="date" max="${today()}" value="${x.from}"></label><label id="stageEnd">Закончили<input name="end" type="date" max="${today()}" value="${x.state==='готово'?x.to:''}"></label></div><p class="meta">Деньги и дни рабочих от этого не меняются.</p>`,
   async v=>{
    const start=v.state==='не начат'?'':v.start,end=v.state==='готово'?v.end:'';
    if(v.state==='не начат'&&x.man)return toast('На этом этапе уже есть дни рабочих');
    if(start&&end&&end<start)return toast('Конец раньше начала');
    if(await enqueue('markStage',{objectId:id,stageId:s.id,state:v.state,start,end},`Этап «${x.name}»: ${v.state}`))closeModals();
   });
  const state=entryBody.querySelector('[name=state]'),start=entryBody.querySelector('[name=start]'),end=entryBody.querySelector('[name=end]');
  const show=()=>{$('#stageStart').hidden=state.value==='не начат';$('#stageEnd').hidden=state.value!=='готово';if(state.value!=='не начат'&&!start.value)start.value=today();if(state.value==='готово'&&!end.value)end.value=today()};
  state.addEventListener('change',show);show();
 },
 ideaadd:()=>ideaForm(),ideaedit:d=>ideaForm(d.id,findIdea(d)),
 ideadrop:d=>{const x=findIdea(d);if(confirm(`Убрать из планов: ${x.what}?`))enqueue('updateIdea',{objectId:d.id,ideaId:x.id,drop:true},`Убрано из планов: ${x.what}`)},
 ideaplace:d=>{
  const x=findIdea(d),o=byObject(d.id),full=details[d.id];
  openForm('Поставить в работу',field('Что сделать',`<input name="name" value="${esc(x.what)}" required autocomplete="off">`)+`<input type="hidden" name="objectId" value="${esc(d.id)}">`+subPick+field('Куда',`<select name="where"><option value="work">Отдельная работа</option><option value="stage">Этап в график этой работы, последним</option></select>`)+`<div class="grid2 keep2" id="ideaWork">${field('Сделать до, если известно',`<input name="due" type="date" min="${today()}">`)}${field('Кто делает',`<input name="who" value="" autocomplete="off">`)}</div>`,
   async v=>{
    const name=v.name.trim();if(!name)return toast('Напишите, что сделать');
    if(v.where==='stage'){
     const old=stagesOf(full,v.sub);if(old.some(s=>s.name.toLowerCase()===name.toLowerCase()))return toast('Такой этап в графике уже есть');
     if(await enqueue('saveStages',{objectId:o.id,sub:v.sub,stages:[...old.map(s=>({id:s.id,name:s.name})),{name}],ideaId:x.id},`В график, ${v.sub}: ${name}`))closeModals();return;
    }
    if(await enqueue('addWork',{objectId:o.id,sub:v.sub,name,status:'Не начато',...(v.due?{due:v.due}:{}),...(v.who.trim()?{who:v.who.trim()}:{}),ideaId:x.id},`В работу: ${name}`))closeModals();
   },'Поставить');
  form.sub=x.sub;fillSubs();
  const where=entryBody.querySelector('[name=where]');where.addEventListener('change',()=>{$('#ideaWork').hidden=where.value==='stage'});
 },
};
/* ---------- в планах ---------- */
const findIdea=d=>details[d.id].ideas.find(x=>x.id===d.key);
function ideaRow(o,x){
 const button=(act,text,main)=>`<button class="${main?'primary':'secondary'}" data-do="${act}" data-id="${esc(o.id)}" data-key="${esc(x.id)}">${text}</button>`;
 return `<div class="lg-ur lg-idea"><div><b>${esc(x.what)}</b><small>${[x.sub||'работа не выбрана',x.note].filter(Boolean).map(esc).join(' · ')}</small>${x.agreed==='да'?'':'<em>Не обсуждено до конца</em>'}${x.who?`<small>Кто знает, с кем обсудить: ${esc(x.who)}</small>`:''}</div><div class="lg-buttons">${button('ideaplace','Поставить в работу',true)}${button('ideaedit','Изменить')}${button('ideadrop','Убрать')}</div></div>`;
}
function ideaForm(id,x){
 openForm(x?'Изменить запись':'В планы',field('Что сделать',`<input name="what" value="${esc(x?.what)}" required autocomplete="off">`)+(x?`<input type="hidden" name="objectId" value="${esc(id)}">`:placeFields())+'<label id="subField">Подобъект, если известен<select name="sub"></select></label>'+field('Кто знает, с кем обсудить',`<input name="who" value="${esc(x?.who)}" autocomplete="off">`)+field('Заметка',`<input name="note" value="${esc(x?.note)}" autocomplete="off">`)+`<label class="lg-check"><input type="checkbox" name="open" ${x?.agreed==='да'?'':'checked'}><span>Не обсуждено до конца</span></label><p class="meta">Срок и исполнитель не нужны. Заказчик этого списка не видит.</p>`,
  async v=>{
   const what=v.what.trim();if(!what)return toast('Напишите, что сделать');
   const entry={objectId:v.objectId,what,sub:v.sub,who:v.who.trim(),note:v.note.trim(),agreed:!v.open};
   if(await enqueue(x?'updateIdea':'addIdea',x?{...entry,ideaId:x.id}:{...entry,today:today()},`В планах: ${what}`))closeModals();
  },x?'Сохранить':'Добавить');
 Object.assign(form,{sub:x?.sub,anySub:true});fillSubs();
}

/* ---------- цены материалов и расценки работ ---------- */
let priceSearch='';
function pricesHtml(kind){
 const works=kind==='works',q=priceSearch.trim().toLowerCase(),groups=new Map();
 const all=works?state.library.works.filter(w=>w.googleId||queued('work',w)):state.library.materials.filter(m=>m.googleId||queued('material',m));
 const list=all.filter(x=>!q||[x.name,works?categoryName(x.categoryId):x.category,works?'':supplierName(x.supplierId),x.note].join(' ').toLowerCase().includes(q));
 list.forEach(x=>{const name=(works?categoryName(x.categoryId):x.category)||'Прочее',key=name.trim().toLowerCase();if(!groups.has(key))groups.set(key,{name:name.trim(),rows:[]});groups.get(key).rows.push(x)});
 const sorted=works?[...groups.values()]:[...groups.values()].sort((a,b)=>a.name.localeCompare(b.name,'ru'));
 return `<div class="lg-head"><div><h1>${works?'Расценки работ':'Цены материалов'}</h1><div class="meta">${all.length?`Всего: ${all.length}. `:''}Нажмите на строку, чтобы изменить цену</div></div><div class="actions"><button class="primary" data-do="price" data-kind="${kind}">+ Добавить</button></div></div>`+
  `<input id="priceSearch" class="lg-search" placeholder="${works?'Поиск работы':'Поиск: материал, поставщик'}" value="${esc(priceSearch)}">`+
  (sorted.map(g=>`<h2 class="lg-title">${esc(g.name[0].toUpperCase()+g.name.slice(1))}</h2><section class="lg-card">${g.rows.map(works?workPriceRow:materialPriceRow).join('')}</section>`).join('')||`<div class="empty"><b>${all.length?'Ничего не найдено':connected()?'Загружаю из Google…':'Google Таблицы не подключены'}</b></div>`);
}
const queued=(field,x)=>pendingSync().some(i=>i[field]&&String(i[field].id)===String(x.googleId||x.id));
const priceRow=(kind,x,small,value,under)=>`<button class="lg-row lg-link" data-do="price" data-kind="${kind}" data-id="${esc(x.id)}"><div><b>${esc(x.name)}</b><small>${esc(small.filter(Boolean).join(' · '))}</small></div><div class="r"><b>${value?money(value):'нет цены'}</b><small>${esc(under)}</small></div><i>›</i></button>`;
const materialPriceRow=m=>{const qty=num(m.packQuantity)||1,price=materialPackPrice(m);
 return priceRow('materials',m,[supplierName(m.supplierId),queued('material',m)?'ждёт отправки':''],price,qty===1?`за ${m.packaging||m.unit}, с НДС`:`${m.packaging||'упаковка'} ${qtyText(qty)} ${m.unit}, ${money(price/qty)} за ${m.unit}`)};
const workPriceRow=w=>priceRow('works',w,[w.cost?`нам ${money(w.cost)}${w.sell?`, маржинальность ${pct((w.sell-w.cost)/w.sell)}`:''}`:'наша стоимость не указана',w.active===false?'не используется':'',queued('work',w)?'ждёт отправки':''],w.sell,`за ${w.unit}`);
window.ledgerPrices=()=>{if(page==='materials'||page==='works')draw()};

/* ---------- сметы ---------- */
// Черновики лежат на вкладке «Сметы» таблицы объекта. Утверждённая смета это работы с ценой, отдельной копии у неё нет.
const est={tab:'open',objectId:'',id:'',sub:'',client:false,back:'estimates'};
// Накладные расходы считаются от итога и стоит под ним; цены строк заказчик видит без него. В утверждённой смете это отдельная работа.
const FEE='Накладные и плановые расходы',FEE_OLD='Вознаграждение за организацию работ',feeText=share=>`${FEE}, ${pct(share)}, согласовано с заказчиком`,isFee=l=>[FEE,FEE_OLD].some(x=>String(l.name).startsWith(x));
const BASIS_CLIENT='цена заказчику',BASIS_COST='себестоимость';
const EST_CLASS={'черновик':'draft','отправлена':'sent','утверждена':'ok','закрыта':'closed','сметы нет':'none'};
const estObjects=()=>objects().filter(o=>!o.problem&&(!est.objectId||o.id===est.objectId)&&(est.tab==='closed'||!isArchive(o)));
async function loadEstimates(){for(const o of estObjects())await openObject(o.id)}
// Правки, которые ещё не ушли в таблицу, показываем поверх загруженного.
function draftsOf(o,sub){
 const all=new Map((details[o.id]?.estimates||[]).map(e=>[e.id,e]));
 outbox.filter(x=>x.action==='saveEstimate'&&x.entry.objectId===o.id).forEach(x=>all.set(x.entry.estimate.id,x.entry.estimate));
 return [...all.values()].filter(e=>['черновик','отправлена'].includes(e.state)&&(!sub||e.sub===sub));
}
const filled=v=>v!==''&&v!==null&&v!==undefined;
const lineSum=l=>filled(l.qty)&&filled(l.price)?num(l.qty)*num(l.price):null;
const linesSum=lines=>lines.reduce((s,l)=>s+(lineSum(l)||0),0);
// Строки раздела «Наши расходы» видит только владелец: в цену, документ заказчику и «Работы» они не идут.
// «Далее требуется» заказчик видит под итогом: цены предварительные, в сумму и в «Работы» не идут.
const COST_SECTION='Наши расходы',LATER_SECTION='Далее требуется',isOwn=l=>l.section===COST_SECTION,isLater=l=>l.section===LATER_SECTION,clientLines=lines=>lines.filter(l=>!isOwn(l)&&!isLater(l)),ownLines=lines=>lines.filter(isOwn),laterLines=lines=>lines.filter(isLater);
const estTotal=e=>round2(linesSum(clientLines(e.lines))*(1+num(e.markup)));
// Красным: строка без цены или с ценой, которую ещё нужно согласовать (отметка стоит в начале заметки, поэтому видна и в таблице).
// Плановый расход сметы: себестоимость строк плюс «Наши расходы». Отмечено, что в «Наших расходах» всё, тогда себестоимость строк не прибавляем, иначе она вошла бы дважды.
// В смете «себестоимость плюс наценка» без «Наших расходов» цена строки и есть наша себестоимость.
const lineCost=(l,byPrice)=>{const cost=filled(l.cost)?l.cost:byPrice?l.price:'';return filled(l.qty)&&filled(cost)?num(l.qty)*num(cost):null};
const ownOnly=e=>e.costsFull==='да'&&ownLines(e.lines).length>0,priceIsCost=e=>e.basis===BASIS_COST&&!ownLines(e.lines).length;
function planOf(e){
 const own=ownLines(e.lines),full=ownOnly(e),byPrice=priceIsCost(e),lines=clientLines(e.lines),costs=full?[]:lines.map(l=>lineCost(l,byPrice)),known=costs.filter(x=>x!==null),name=l=>String(l.name).trim().toLowerCase();
 return{cost:round2(linesSum(own)+known.reduce((a,x)=>a+x,0)),any:known.length>0||own.some(l=>lineSum(l)!==null),missing:full?0:lines.filter((l,i)=>lineSum(l)&&costs[i]===null).length,blank:own.filter(l=>lineSum(l)===null).length,twice:full?[]:lines.filter((l,i)=>costs[i]&&own.some(x=>name(x)===name(l)&&lineSum(x))).map(l=>l.name)};
}
const PENDING='Требует согласования',isMarked=l=>String(l.note||'').startsWith(PENDING),isPending=l=>!isLater(l)&&(lineSum(l)===null||isMarked(l)),plainNote=l=>isMarked(l)?l.note.slice(PENDING.length).replace(/^[.,:;\s]+/,''):l.note||'';
const pendingTag=`<span class="lg-pend-tag">${PENDING}</span>`;
const estPending=id=>outbox.some(x=>x.action==='saveEstimate'&&x.entry.estimate.id===id);
const bySection=lines=>{const groups=new Map();lines.forEach((l,i)=>{const k=l.section||'';if(!groups.has(k))groups.set(k,[]);groups.get(k).push([l,i])});return [...groups]};
// Вид у всех смет один: сначала работы, потом материалы, внутри них помещения, если они указаны.
const WORKS='Работы',MATERIALS='Материалы',isMaterial=l=>l.section?/материал/i.test(l.section):/^(материал|покупка)/i.test(l.name||''),roomOf=l=>String(l.section||'').replace(/(^|[,\s]+)(работа|работы|материалы)$/i,'').trim();
const sectionOf=(kind,room)=>kind===MATERIALS?room?`${room}, материалы`:MATERIALS:room||WORKS;
function byKind(lines){
 const all=lines.map((l,i)=>[l,i]);
 return [[WORKS,all.filter(([l])=>!isMaterial(l))],[MATERIALS,all.filter(([l])=>isMaterial(l))]].filter(([,rows])=>rows.length).map(([kind,rows])=>{
  const rooms=new Map();rows.forEach(x=>{const k=roomOf(x[0]);if(!rooms.has(k))rooms.set(k,[]);rooms.get(k).push(x)});
  // Строки без помещения идут первыми, чтобы не попасть под чужой заголовок.
  return [kind,[...rooms].sort((a,b)=>!!a[0]-!!b[0])]});
}

function estimatesHtml(){
 const list=estObjects(),missing=list.filter(o=>!details[o.id]).length,pick=objects().filter(o=>!o.problem);
 const old=state.sections.some(s=>s.works.length)?'<button class="secondary lg-wide" data-do="oldestimate">Прежняя смета, сохранённая в этом устройстве</button>':'';
 return head('Сметы',overview,'<button class="primary" data-do="newestimate">+ Новая смета</button>')+
  `<select id="estObject" class="lg-search" aria-label="Объект"><option value="">Все объекты</option>${pick.map(o=>`<option value="${esc(o.id)}" ${o.id===est.objectId?'selected':''}>${esc(o.title)}</option>`).join('')}</select>`+
  `<div class="lg-tabs">${[['open','Открытые работы'],['closed','Закрытые']].map(([k,t])=>`<button class="${est.tab===k?'active':''}" data-do="esttab" data-tab="${k}">${t}</button>`).join('')}</div>`+
  (missing&&overview?`<p class="meta">${loading?'Загружаю сметы…':'Часть объектов ещё не загружена.'}</p>`:'')+
  (overview?list.map(est.tab==='open'?openEstimates:closedEstimates).join('')||'<div class="empty"><b>Смет нет</b></div>':emptyText())+old;
}
const estRow=(status,title,small,value,link,red='')=>`<button class="lg-row lg-link lg-est ${EST_CLASS[status]}" ${link}><div><b>${esc(title)}</b><small><em>${status}</em>${small?` · ${esc(small)}`:''}</small>${red?`<small class="lg-pend-tag">${esc(red)}</small>`:''}</div><div class="r"><b>${value}</b></div><i>›</i></button>`;
const estTitle=(e,twins)=>twins>1||e.title&&e.title!==e.sub?e.title||e.sub:e.sub;
function openEstimates(o){
 const drafts=draftsOf(o),sent=drafts.filter(e=>e.state==='отправлена'),subs=openSubsOf(o),ok=subs.filter(s=>num(s.estimate));
 const none=details[o.id]?subs.filter(s=>!num(s.estimate)&&!drafts.some(e=>e.sub===s.name)):[];
 const draftRow=e=>{const pending=e.lines.filter(isPending).length,noMarkup=e.basis===BASIS_COST&&!num(e.markup);return estRow(e.state,estTitle(e,drafts.filter(x=>x.sub===e.sub).length),[estPending(e.id)?'ждёт отправки в таблицу':'',e.markup?`с наценкой ${pct(e.markup)}`:''].filter(Boolean).join(' · '),cash(estTotal(e)),`data-do="estimate" data-id="${esc(o.id)}" data-est="${esc(e.id)}"`,[pending?`${PENDING.toLowerCase()}: ${pending}`:'',noMarkup?'наценка не решена':''].filter(Boolean).join(' · '))};
 const part=(title,rows,total)=>rows.length?`<h2 class="lg-title">${title}: ${rows.length}${total===undefined?'':`<span>${cash(total)}</span>`}</h2><section class="lg-card lg-ests">${rows.join('')}</section>`:'';
 return `<h2 class="lg-object-title">${esc(o.title)}</h2>`+
  part('Черновики',drafts.filter(e=>e.state==='черновик').map(draftRow),undefined)+
  part('Отправлены заказчику',sent.map(draftRow),undefined)+
  part('Утверждены, работа идёт',ok.map(s=>estRow('утверждена',s.name,`получено ${cash(s.received)}`,cash(s.estimate),`data-do="worksestimate" data-id="${esc(o.id)}" data-i="${o.subs.indexOf(s)}"`)),ok.reduce((a,s)=>a+num(s.estimate),0))+
  part('Работы без сметы',none.map(s=>estRow('сметы нет',s.name,num(s.draft)?`черновая сумма ${cash(s.draft)}`:'нажмите, чтобы создать','+',`data-do="newestimate" data-id="${esc(o.id)}" data-i="${o.subs.indexOf(s)}"`)));
}
function closedEstimates(o){
 const list=o.subs.filter(s=>s.status==='закрыто'&&num(s.estimate));if(!list.length)return '';
 return `<h2 class="lg-title">${esc(o.title)}: ${list.length}<span>${cash(list.reduce((a,s)=>a+num(s.estimate),0))}</span></h2><section class="lg-card lg-ests">${list.map(s=>estRow('закрыта',s.name,`получено ${cash(s.received)}`,cash(s.estimate),`data-do="worksestimate" data-id="${esc(o.id)}" data-i="${o.subs.indexOf(s)}"`)).join('')}</section>`;
}
function showEstimate(objectId,id,sub){est.back=['object','sub'].includes(page)?page:page==='estimate'?est.back:'estimates';Object.assign(est,{page:objectId,id,sub,client:false});go('estimate');openObject(objectId)}
// Открытая смета в одном виде: черновик или утверждённые работы.
function currentEstimate(){
 const o=byObject(est.page);if(!o)return null;
 if(est.id){const e=draftsOf(o).find(x=>x.id===est.id);return e?{o,e,sub:e.sub,title:e.title||e.sub,state:e.state,markup:num(e.markup),basis:e.basis,lines:e.lines,total:estTotal(e)}:null}
 const s=o.subs.find(x=>x.name===est.sub);if(!s)return null;
 // Раздел в «Работах» записан в начале названия: возвращаем его по утверждённой смете, оттуда же берём «Далее требуется».
 const approved=(details[o.id]?.estimates||[]).filter(x=>x.state==='утверждена'&&x.sub===s.name),sections=[...new Set(approved.flatMap(x=>clientLines(x.lines).map(l=>l.section)).filter(Boolean))];
 const lines=(details[o.id]?.works||[]).filter(w=>w.sub===s.name&&w.status!=='Отменено').map(w=>{const name=String(w.name).replace(/^(Основная|Доп):\s*/,''),section=sections.find(x=>name.startsWith(x+': '))||'';return{...w,name:section?name.slice(section.length+2):name,section}});
 return{o,s,approved,later:approved.flatMap(x=>laterLines(x.lines)),sub:s.name,title:s.name,state:s.status==='закрыто'?'закрыта':'утверждена',markup:0,basis:BASIS_CLIENT,lines,total:num(s.estimate)};
}
const estBack=()=>`<button class="lg-back" data-do="estback">← ${est.back==='object'?esc(byObject(est.page)?.title):est.back==='sub'?esc(subName):'Сметы'}</button>`;
/* Файл PDF готовим заранее, как только открыт документ: Safari открывает и отправляет файл только сразу по нажатию. */
let pdf={id:'',html:'',title:'',file:null,url:'',error:''};
function pdfHtml(id,html,name){
 if(busyObjects.has(id))return '<button class="primary" disabled>Загружаю свежие цифры…</button>';
 const title=`${name}, ${new Date().toLocaleDateString('ru-RU')}`;
 if(pdf.html!==html||pdf.title!==title){pdf={id,html,title,file:null,url:'',error:''};preparePdf(pdf)}
 return `<span id="pdfButtons">${pdfButtons()}</span>`;
}
function pdfNote(id){
 const text=busyObjects.has(id)?'':pdf.error||(freshObjects.has(id)?'':'Свежие цифры не загрузились, показана сохранённая копия. Перед отправкой нажмите «Обновить» (две стрелки по кругу).');
 return text?`<div class="lg-note lg-note-red">${esc(text)}</div>`:'';
}
function showPdf(){const box=$('#pdfButtons');if(box){box.innerHTML=pdfButtons();$('#pdfNote').innerHTML=pdfNote(pdf.id)}}
function pdfButtons(){
 if(pdf.error)return '<button class="secondary" data-do="pdfretry">Подготовить PDF ещё раз</button>';
 if(!pdf.file)return '<button class="primary" disabled>Готовлю PDF…</button>';
 return `<a class="primary lg-icon" href="${pdf.url}" target="_blank" ${iconLabel('Открыть PDF')}>${ICONS.pdf}</a>${navigator.canShare?.({files:[pdf.file]})?`<button class="secondary lg-icon" data-do="pdfshare" ${iconLabel('Отправить или сохранить')}>${ICONS.share}</button>`:''}`;
}
async function preparePdf(job){
 try{job.file=await makePdf(job.html,job.title);job.url=URL.createObjectURL(job.file)}
 catch(e){console.error(e);job.error='Файл PDF не получился. Проверьте интернет и попробуйте ещё раз.'}
 if(job===pdf)showPdf();
}
const pdfActions={
 pdfretry:()=>{pdf={...pdf,error:''};showPdf();preparePdf(pdf)},
 pdfshare:()=>navigator.share({files:[pdf.file],title:pdf.title}).catch(e=>{if(e.name!=='AbortError'){console.error(e);toast('Не получилось отправить. Откройте PDF и отправьте его оттуда')}}),
};
// Маржа = сколько останется ÷ цена заказчику. Видна только на вкладке «Для меня»: в документ заказчику эти функции не вызываются.
const marginTile=(title,cost,income,empty,warn,partly)=>{const left=round2(income-cost);return `<div class="lg-margin"><span>${title}</span>${empty?`<strong>–</strong><small>${empty}</small>`:`<strong${left<0?' class="lg-bad"':''}>${income?(partly?'до ':'')+pct(left/income):'–'}</strong><small>расходы ${cash(cost)}, ${left<0?`убыток ${cash(-left)}`:`останется ${cash(left)}`}</small>`}${warn?`<small class="lg-margin-warn">${warn}</small>`:''}</div>`};
const linesText=n=>`${n} ${n%10===1&&n%100!==11?'строке':'строкам'}`;
function marginsHtml(c){
 const {o,e,total}=c,s=c.s||o.subs.find(x=>x.name===c.sub),plans=(e?[e]:c.approved).map(planOf),add=k=>round2(plans.reduce((a,x)=>a+x[k],0)),twice=plans.flatMap(x=>x.twice);
 // В утверждённой работе могут быть строки, которых в смете не было: их плановый расход неизвестен.
 const works=e?0:c.lines.filter(l=>lineSum(l)&&!isFee(l)).length,covered=e?0:c.approved.flatMap(x=>clientLines(x.lines)).filter(l=>lineSum(l)).length;
 const missing=add('missing')+Math.max(0,works-covered),blank=add('blank');
 const planWarn=[missing?`маржа неполная, нет расходов по ${linesText(missing)}`:'',blank?`в «Наших расходах» без цены: ${blank}`:'',twice.length?`возможно, посчитано дважды: ${esc(twice.join(', '))}`:''].filter(Boolean).join('<br>');
 const plan=marginTile('Маржа плановая',add('cost'),total,plans.some(x=>x.any)?'':'наши расходы не вписаны',plans.some(x=>x.any)?planWarn:'',missing||blank);
 // Чеки и дни привязаны к работе, а не к смете: у работы с утверждённой сметой цена допработ прибавляется к ней.
 const others=e?draftsOf(o,c.sub).filter(x=>x.id!==e.id).length:0,income=round2(total+(e?num(s?.estimate):0)),cost=num(s?.cost);
 const factWarn=[others||e&&num(s?.estimate)?'расход общий на всю работу, у неё несколько смет':'',cost&&c.state!=='закрыта'?'пока работа идёт, расход растёт':''].filter(Boolean).join('<br>');
 return `<div class="lg-margins">${plan}${marginTile('Маржа по факту',cost,income,cost?'':'чеков и дней пока нет',factWarn)}</div>`;
}
function estimateHtml(){
 const c=currentEstimate();
 if(!c)return estBack()+head('Смета')+(details[est.page]?'<div class="empty"><b>Черновика больше нет</b><span>Смета утверждена или удалена. Посмотрите в списке смет.</span></div>':emptyText());
 const {o,e,lines,total}=c,priceLines=clientLines(lines),own=ownLines(lines),blank=priceLines.filter(l=>lineSum(l)===null).length,pending=e?(est.client?priceLines:lines).filter(isPending).length:blank,cost=c.basis===BASIS_COST;
 const view=`<div class="lg-choice"><button class="${est.client?'':'active'}" data-do="estview" data-v="">Для меня</button><button class="${est.client?'active':''}" data-do="estview" data-v="1">Для заказчика</button></div>`;
 const top=estBack()+head(c.title,details[o.id],est.client?pdfHtml(o.id,estimatePaper(),`Смета, ${c.title}`):e?'<button class="primary" data-do="estline">+ Строка</button>':'')+`<p class="meta">Объект: ${esc(o.title)}${c.title===c.sub?'':`. Работа: ${esc(c.sub)}`}</p>`+view;
 const warn=[pending?`Красным отмечено то, что требует согласования: ${pending}.${blank?` Из них без цены для заказчика: ${blank}, в сумму они не входят.`:''}`:'',cost&&!c.markup?'Это себестоимость, наценки нет. Заказчику пока не отправляйте: впишите наценку в «Настройки сметы».':''].filter(Boolean).map(x=>`<div class="lg-note lg-note-red">${x}</div>`).join('');
 if(est.client)return top+warn+`<div id="pdfNote">${pdfNote(o.id)}</div>`+
  `<p class="meta lg-swipe">Таблица шире экрана, двигайте её пальцем вбок. В PDF она помещается целиком.</p><div class="lg-paper-wrap"><div class="lg-paper">${estimatePaper()}</div></div>`+(e&&e.state==='черновик'?'<button class="secondary lg-wide" data-do="eststate" data-state="отправлена">Я отправил смету, отметить</button><p class="meta">Только ставит пометку «отправлена». Сама ERP заказчику ничего не посылает.</p>':'');
 const lineMargin=l=>{if(!e||full||isOwn(l)||isLater(l)||!filled(l.cost)&&!byPrice)return '';const spent=lineCost(l,byPrice),income=(lineSum(l)||0)*(1+num(c.markup));return spent===null||!income?'':`<small class="lg-line-margin">нам ${cash(spent)}, останется ${cash(income-spent)}, ${pct((income-spent)/income)}</small>`};
 const row=([l,i])=>{const sum=lineSum(l),red=e?isPending(l):sum===null&&!isLater(l),pend=red?' lg-pend':'',text=`<div>${esc(l.name)}<small>${filled(l.qty)?`${qtyText(l.qty)} ${esc(l.unit)}`:'количество не указано'}${filled(l.price)?` × ${money(l.price)}`:''}${plainNote(l)?` · ${esc(plainNote(l))}`:''}</small>${red?pendingTag:''}${lineMargin(l)}</div><div class="r">${sum===null?isLater(l)?'уточняется':'<span class="lg-bad">нет цены</span>':cash(sum)}</div>`;
  return e?`<button class="lg-row lg-link${pend}" data-do="estline" data-i="${i}">${text}<i>›</i></button>`:c.state==='утверждена'?`<button class="lg-row lg-link${pend}" data-do="estwork" data-row="${l.row}">${text}<i>›</i></button>`:`<div class="lg-row${pend}">${text}</div>`};
 const groups=byKind(lines).flatMap(([kind,rooms])=>rooms.map(([room,rows])=>[room?`${kind}. ${room}`:kind,rows.filter(([l])=>!isOwn(l)&&!isLater(l))])).filter(([,rows])=>rows.length),ahead=e?bySection(lines).filter(([name])=>name===LATER_SECTION):bySection(c.later||[]),mine=bySection(lines).filter(([name])=>name===COST_SECTION),plain=round2(linesSum(priceLines)),spend=round2(linesSum(own)),full=e&&ownOnly(e),byPrice=e&&priceIsCost(e);
 return top+`<section class="lg-card lg-total lg-est ${EST_CLASS[c.state]}"><small class="lg-badge">${c.state}</small><strong>${cash(total)}</strong><p>${cost?`${own.length?'Заказчику до наценки':'Себестоимость'} ${cash(plain)}${c.markup?`, наценка ${pct(c.markup)}: ${cash(total-plain)}`:''}`:c.markup?`Без наценки ${cash(plain)}, наценка ${pct(c.markup)}`:'Цены для заказчика, без НДС'}</p>${marginsHtml(c)}${e?.note?`<p>${esc(e.note)}</p>`:''}${c.s?`<p>Получено ${cash(c.s.received)}, расход ${cash(c.s.cost)}</p>`:''}</section>`+warn+
  (groups.map(([name,rows])=>`<h2 class="lg-title">${esc(name)}<span>${cash(linesSum(rows.map(r=>r[0])))}</span></h2><section class="lg-card">${rows.map(row).join('')}</section>`).join('')||'<div class="empty"><b>Строк пока нет</b><span>Добавьте первую кнопкой «+ Строка».</span></div>')+
  ahead.map(([name,rows])=>`<h2 class="lg-title">${name}, вне суммы<span>${cash(linesSum(rows.map(r=>r[0])))}</span></h2><section class="lg-card">${rows.map(row).join('')}</section>`).join('')+
  mine.map(([name,rows])=>`<h2 class="lg-title">${name}, видите только вы<span>${cash(spend)}</span></h2><section class="lg-card">${rows.map(row).join('')}</section><p class="meta">${full?'Отмечено: здесь все расходы. Себестоимость в самих строках сметы не прибавляется.':'Что уже вписано в строке сметы как «Наша себестоимость», сюда второй раз не вносите.'}</p><button class="secondary lg-wide" data-do="estfull">${full?'Здесь ещё не все расходы':'Здесь все расходы на эту смету'}</button>`).join('')+
  (e?`<div class="lg-buttons"><button class="primary" data-do="estline">+ Строка</button><button class="secondary" data-do="estsetup">Настройки сметы</button>${e.state==='отправлена'?'<button class="secondary" data-do="eststate" data-state="черновик">Вернуть в черновики</button>':''}<button class="secondary" data-do="estdrop">Удалить</button></div><button class="primary lg-wide lg-approve" data-do="estapprove">Заказчик согласен, утвердить</button>`:c.state==='утверждена'?`<p class="meta">Смета утверждена. Нажмите на строку, чтобы изменить цену или готовность. Дополнительные работы оформляйте новой сметой.</p><button class="secondary lg-wide" data-do="newestimate" data-id="${esc(o.id)}" data-i="${o.subs.indexOf(c.s)}">+ Допработы, новая смета</button>${c.approved.map(x=>`<button class="secondary lg-wide" data-do="estreopen" data-est="${esc(x.id)}">Вернуть в черновики и изменить${c.approved.length>1?`: ${esc(x.title||x.sub)}`:''}</button>`).join('')}`:'');
}
// Единый вид документа для заказчика: шапка, сведения, таблица, итог, условия, подписи. Названия компании в сметах пока нет (решение владельца).
function docPaper({title,facts,table,sums,after='',fine,terms,signs}){
 return `<div class="doc"><div class="doc-head"><h1>${esc(title)}</h1><span>${new Date().toLocaleDateString('ru-RU')}</span></div>`+
  `<div class="doc-facts">${facts.map(([k,v])=>`<div><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('')}</div>${table}${sums}${after}`+
  `<div class="doc-end">${terms?`<div class="doc-terms"><b>Примечания</b><p>${esc(terms).replace(/\n/g,'<br>')}</p></div>`:''}<p class="lg-fine">${esc(fine)}</p>${signs?'<div class="doc-signs"><div>Подрядчик</div><div>Заказчик</div></div>':''}</div></div>`;
}
// Перечень после двоеточия печатаем под названием: «Работа: резка, подготовка».
const workText=name=>{const i=String(name).indexOf(': ');return i>0?`${esc(name.slice(0,i))}<small class="doc-parts">${esc(name.slice(i+2))}</small>`:esc(name)};
function laterPaper(lines){
 if(!lines.length)return '';const sum=linesSum(lines);
 return `<div class="doc-later"><h2>${LATER_SECTION}</h2><table><tbody>${lines.map(l=>`<tr><td>${workText(l.name)}</td><td class="r">${lineSum(l)===null?'цена уточняется':money(lineSum(l))}</td></tr>`).join('')}${sum?`<tr class="sec"><td>Предварительно</td><td class="r">${money(sum)}</td></tr>`:''}</tbody></table><p class="lg-fine">Цены предварительные, в сумму сметы не входят.</p></div>`;
}
function estimatePaper(){
 const c=currentEstimate();if(!c)return '';
 const all=clientLines(c.lines),fees=c.e?[]:all.filter(isFee),lines=all.filter(l=>!fees.includes(l));let n=0;
 const sumOf=rows=>rows.some(([l])=>lineSum(l)!==null)?money(linesSum(rows.map(r=>r[0]))):'';
 const line=([l])=>{const sum=lineSum(l),red=c.e?isPending(l):sum===null;return `<tr${red?' class="pend"':''}><td>${++n}</td><td>${workText(l.name)}${red?` <small>${PENDING.toLowerCase()}</small>`:''}</td><td class="r">${filled(l.qty)?qtyText(l.qty):''}</td><td>${esc(l.unit)}</td><td class="r">${filled(l.price)?money(l.price):''}</td><td class="r">${sum===null?'':money(sum)}</td></tr>`};
 const body=byKind(lines).map(([kind,rooms])=>`<tbody><tr class="sec"><td colspan="5">${kind}</td><td class="r">${sumOf(rooms.flatMap(x=>x[1]))}</td></tr>${rooms.map(([room,rows])=>(room?`<tr class="room"><td colspan="5">${esc(room)}</td><td class="r">${sumOf(rows)}</td></tr>`:'')+rows.map(line).join('')).join('')}</tbody>`).join('');
 const plain=round2(linesSum(lines)),blank=lines.some(l=>lineSum(l)===null),got=c.s?num(c.s.received):0,fee=c.markup?[[feeText(c.markup),round2(c.total-plain)]]:fees.map(l=>[esc(l.name),lineSum(l)||0]),rows=fee.length?[['Итого',plain],...fee]:[];
 return docPaper({title:c.e?'Предварительная смета':'Смета',facts:[['Объект',c.o.title],['Работа',c.title]],
  table:`<table><thead><tr><th>№</th><th>Наименование</th><th class="r">Кол-во</th><th>Ед.</th><th class="r">Цена</th><th class="r">Сумма</th></tr></thead>${body}</table>`,
  sums:sumBlock(rows,[fee.length?'Всего':'Итого',c.total])+(got?`<div class="sum"><div><span>Получено</span><b>${money(got)}</b></div><div><span>${c.total-got<0?'Переплата':'Остаток к оплате'}</span><b>${money(Math.abs(round2(c.total-got)))}</b></div></div>`:''),
  after:laterPaper(c.e?laterLines(c.lines):c.later||[]),
  fine:`${c.basis===BASIS_COST||lines.some(isMaterial)?'Материалы с НДС, работа без НДС.':'Цены без НДС.'}${lines.some(l=>c.e?isPending(l):lineSum(l)===null)?' Строки, отмеченные красным, требуют согласования.':''}${blank?' Строки без цены в итог не вошли.':''}`,terms:c.e?.terms,signs:c.state!=='закрыта'});
}
/* Правка сметы. Каждое изменение сразу уходит в очередь; неотправленную прежнюю версию заменяем новой. */
async function saveEst(o,e,label){
 for(const x of outbox.filter(x=>x.action==='saveEstimate'&&x.entry.estimate.id===e.id&&!x.busy)){await dropEntry(x.id);outbox=outbox.filter(y=>y!==x)}
 const list=details[o.id]?.estimates;if(list){const i=list.findIndex(x=>x.id===e.id);i<0?list.push(e):list[i]=e}
 return enqueue('saveEstimate',{objectId:o.id,newSub:!o.subs.some(s=>s.name===e.sub),estimate:e},label||`Смета «${e.title||e.sub}», ${o.title}`);
}
const changeEst=(change,label)=>{const c=currentEstimate();if(!c?.e)return false;const e=structuredClone(c.e);change(e);return saveEst(c.o,e,label)};
function openForm(title,html,submit,button='Сохранить'){form={submit};$('#entryTitle').textContent=title;$('#entrySubmit').textContent=button;entryBody.innerHTML=html;closeModals();modal.classList.add('open');modal.scrollTop=0}
const field=(label,html)=>`<label>${label}${html}</label>`,ruNum=v=>filled(v)?String(v).replace('.',','):'';
const basisFields=(basis,markup)=>field('Какие цены в строках',`<select name="basis"><option value="${BASIS_CLIENT}" ${basis===BASIS_CLIENT?'selected':''}>Готовая цена заказчику</option><option value="${BASIS_COST}" ${basis===BASIS_COST?'selected':''}>Наша себестоимость, наценка сверху</option></select>`)+field('Наценка, %',`<input name="markup" inputmode="decimal" value="${markup?ruNum(round2(markup*100)):''}" placeholder="0">`);
const readMarkup=v=>{const m=parseNum(v.markup)/100;if(m<0||m>5){toast('Проверьте наценку');return null}return m};
// Самая частая действующая ставка за день: подсказка, её можно исправить.
function usualRate(){
 const count=new Map();Object.values(people?.rates||{}).forEach(list=>{const now=list.filter(x=>x.from<=today()).sort((a,b)=>a.from.localeCompare(b.from)).at(-1)?.rate;if(now)count.set(now,(count.get(now)||0)+1)});
 return [...count].sort((a,b)=>b[1]-a[1])[0]?.[0]||0;
}
function lineForm(i){
 const c=currentEstimate(),{e}=c,last=clientLines(c.lines).at(-1),l=i===undefined?{section:last?sectionOf(isMaterial(last)?MATERIALS:WORKS,roomOf(last)):WORKS}:c.lines[i],cost=c.basis===BASIS_COST,library=state.library.works.filter(w=>w.active!==false);
 openForm(i===undefined?'Новая строка':'Строка сметы',field('Работа или материал',`<input name="name" list="estWorks" value="${esc(l.name)}" required autocomplete="off"><datalist id="estWorks">${library.map(w=>`<option value="${esc(w.name)}"></option>`).join('')}</datalist>`)+
  `<div class="grid3 keep3">${field('Кол-во',`<input name="qty" inputmode="decimal" value="${ruNum(l.qty)}">`)}${field('Ед.',`<input name="unit" value="${esc(l.unit)}">`)}${field(cost?'Себест., €':'Цена, €',`<input name="price" inputmode="decimal" value="${ruNum(l.price)}">`)}</div>`+
  field('Цена',`<select name="pend"><option value="">Согласована</option><option value="1" ${i!==undefined&&isPending(l)?'selected':''}>Требует согласования, выделить красным</option></select>`)+
  field('Кто видит строку',`<select name="own"><option value="">Заказчик, это его цена</option><option value="1" ${isOwn(l)?'selected':''}>Только я, это наш расход</option><option value="2" ${isLater(l)?'selected':''}>Заказчик, под итогом: «${LATER_SECTION}», в сумму не входит</option></select>`)+
  `<div id="estCost">${e&&ownOnly(e)?'<p class="meta">Все расходы этой сметы стоят в «Наших расходах», себестоимость строки не нужна.</p>':field('Наша себестоимость за единицу, €. Заказчик не увидит',`<input name="cost" inputmode="decimal" value="${ruNum(l.cost)}" placeholder="${e&&priceIsCost(e)?'пусто: как в поле «Себест.»':'сколько это стоит нам'}">`)+`<details class="more-fields"><summary>Посчитать по дням рабочих</summary><div class="grid3 keep3">${field('Людей',`<input id="calcMen" inputmode="decimal">`)}${field('Дней',`<input id="calcDays" inputmode="decimal">`)}${field('Ставка, €',`<input id="calcRate" inputmode="decimal" value="${usualRate()||''}">`)}</div></details><p class="meta" id="estLive"></p>`}</div>`+
  `<div id="estPlace">${field('Куда в смете',`<select name="kind"><option>${WORKS}</option><option ${isMaterial(l)?'selected':''}>${MATERIALS}</option></select>`)}${field('Помещение, если нужно, например «Кухня»',`<input name="room" list="estRooms" value="${isOwn(l)||isLater(l)?'':esc(roomOf(l))}" autocomplete="off"><datalist id="estRooms">${[...new Set(clientLines(c.lines).map(roomOf).filter(Boolean))].map(x=>`<option value="${esc(x)}"></option>`).join('')}</datalist>`)}</div>`+
  field('Заметка для себя, заказчик не увидит',`<input name="note" value="${esc(plainNote(l))}" autocomplete="off">`)+(i===undefined?'':'<button type="button" class="secondary" id="estLineDrop">Удалить строку</button>'),
  async v=>{
   const has=x=>String(x??'').trim()!=='',next={section:v.own==='1'?COST_SECTION:v.own?LATER_SECTION:sectionOf(v.kind,v.room.trim()),name:v.name.trim(),unit:v.unit.trim(),qty:has(v.qty)?parseNum(v.qty):'',price:has(v.price)?parseNum(v.price):'',cost:v.own?'':v.cost===undefined?l.cost??'':has(v.cost)?parseNum(v.cost):'',note:[v.pend?PENDING:'',v.note.trim()].filter(Boolean).join('. ')};
   if(!next.name)return toast('Напишите, какая работа');
   if(await changeEst(e=>{i===undefined?e.lines.push(next):e.lines[i]=next}))closeModals();
  });
 const input=k=>entryBody.querySelector(`[name=${k}]`),whose=()=>{$('#estPlace').hidden=$('#estCost').hidden=!!input('own').value};
 input('own').addEventListener('change',whose);whose();
 // Маржа строки и всей сметы пересчитывается, пока вводят цифры.
 const live=()=>{
  if(!input('cost'))return;
  const val=k=>input(k).value.trim()===''?'':parseNum(input(k).value),draft={...l,name:input('name').value,qty:val('qty'),price:val('price'),cost:val('cost')},next=structuredClone(e);
  i===undefined?next.lines.push(draft):next.lines[i]=draft;
  const spent=lineCost(draft,priceIsCost(next)),income=(lineSum(draft)||0)*(1+num(e.markup)),plan=planOf(next),total=estTotal(next);
  $('#estLive').innerHTML=(spent===null?'Впишите количество и себестоимость, здесь появится маржа.':`По строке: нам ${cash(spent)}, ${income?`останется ${cash(income-spent)}, маржа <b>${pct((income-spent)/income)}</b>`:'цены заказчику нет'}`)+(total&&plan.any?`<br>По смете: останется ${cash(total-plan.cost)}, маржа <b>${pct((total-plan.cost)/total)}</b>${plan.missing?`, неполная: нет расходов по ${linesText(plan.missing)}`:''}`:'');
 };
 ['qty','price','cost'].forEach(k=>input(k)?.addEventListener('input',live));
 if(input('cost'))['calcMen','calcDays','calcRate'].forEach(id=>$('#'+id).addEventListener('input',()=>{
  const sum=['calcMen','calcDays','calcRate'].reduce((a,k)=>a*parseNum($('#'+k).value),1);if(!sum)return;
  if(!input('qty').value.trim())input('qty').value='1';
  const qty=parseNum(input('qty').value);if(qty)input('cost').value=ruNum(Math.round(sum/qty*1e4)/1e4);live();
 }));
 input('name').addEventListener('change',()=>{const w=library.find(x=>x.name===input('name').value);if(!w)return;if(!input('unit').value)input('unit').value=w.unit;const price=cost||input('own').value==='1'?w.cost:w.sell;if(!input('price').value&&price)input('price').value=ruNum(price);if(!cost&&input('cost')&&!input('cost').value&&w.cost)input('cost').value=ruNum(w.cost);live()});live();
 const drop=$('#estLineDrop');if(drop)drop.onclick=async()=>{if(confirm(`Удалить строку «${l.name}»?`)&&await changeEst(e=>{e.lines.splice(i,1)}))closeModals()};
}
function newEstimateForm(id,i){
 const list=active().filter(o=>!o.problem);if(!list.length)return toast('Сначала добавьте объект');
 const start=list.find(o=>o.id===id)||list.find(o=>o.id===est.objectId)||list[0],chosen=i===undefined?'':byObject(id).subs[+i].name,NEW='#new';
 openForm('Новая смета',field('Объект',`<select name="objectId">${list.map(o=>`<option value="${esc(o.id)}" ${o===start?'selected':''}>${esc(o.title)}</option>`).join('')}</select>`)+field('Работа','<select name="sub"></select>')+`<label id="estNewSub">Название новой работы<input name="newSub" autocomplete="off"></label>`+basisFields(BASIS_CLIENT,0),
  async v=>{
   const o=byObject(v.objectId),sub=(v.sub===NEW?v.newSub:v.sub).trim(),markup=readMarkup(v);if(markup===null)return;
   if(!sub)return toast('Напишите название работы');
   if(v.sub===NEW&&o.subs.some(s=>s.name.toLowerCase()===sub.toLowerCase()))return toast('Такая работа уже есть, выберите её в списке');
   // Работы, записанные без цены, сразу становятся строками сметы.
   const same=draftsOf(o,sub).length,lines=same?[]:(details[o.id]?.works||[]).filter(w=>w.sub===sub&&!priced(w)&&w.status!=='Отменено').map(w=>({section:isMaterial(w)?MATERIALS:WORKS,name:w.name,unit:w.unit||'',qty:filled(w.qty)?w.qty:'',price:'',note:''}));
   const extra=num(o.subs.find(s=>s.name===sub)?.estimate),e={id:'S-'+uid(),sub,title:extra?`${sub}, допработы`:same?`${sub}, вариант ${same+1}`:sub,state:'черновик',basis:v.basis,markup,note:'',lines};
   if(await saveEst(o,e,`Новая смета «${e.title}», ${o.title}`)){closeModals();showEstimate(o.id,e.id,'')}
  },'Создать');
 const object=entryBody.querySelector('[name=objectId]'),sub=entryBody.querySelector('[name=sub]'),name=$('#estNewSub');
 const toggle=()=>{name.hidden=sub.value!==NEW;name.querySelector('input').required=!name.hidden};
 const fill=()=>{sub.innerHTML=`<option value="${NEW}">+ Новая работа</option>`+openSubsOf(byObject(object.value)).map(s=>`<option ${s.name===chosen?'selected':''}>${esc(s.name)}</option>`).join('');toggle();openObject(object.value)};
 object.addEventListener('change',fill);sub.addEventListener('change',toggle);fill();
}
function newObjectForm(){
 if(!overview||!navigator.onLine)return toast('Для нового объекта нужна связь');
 const id='E-'+uid();
 openForm('Новый объект',field('Название объекта','<input name="title" required maxlength="60" autocomplete="off">')+field('Первая работа','<input name="sub" autocomplete="off" placeholder="например, Демонтаж">')+field('Прибыль',`<select name="shared"><option value="">вся ваша</option><option value="1">пополам с партнёром</option></select>`),
  async v=>{
   toast('Создаю таблицу объекта, это до минуты');
   try{const data=await ask('addObject',{entry:{id,title:v.title.trim(),sub:v.sub.trim(),shared:!!v.shared}});if(data.error)return toast(data.error);
    closeModals();await loadOverview();go('object',data.objectId);toast('Объект создан. Теперь нажмите «+ Новая смета»')}
   catch(e){console.warn('Object not created',e);toast(e.oldScript?'Нужно обновить скрипт Google':'Google не ответил, повторите')}
  },'Создать');
}
const estimateActions={
 esttab:d=>{est.tab=d.tab;draw();loadEstimates()},oldestimate:()=>go('oldestimate'),
 estimate:d=>showEstimate(d.id,d.est,''),worksestimate:d=>showEstimate(d.id,'',byObject(d.id).subs[+d.i].name),
 newestimate:d=>newEstimateForm(d.id,d.i),newobject:newObjectForm,objestimates:d=>{est.objectId=d.id;est.tab=isArchive(byObject(d.id))?'closed':'open';go('estimates')},
 subestimate:d=>{const o=byObject(d.id),s=o.subs[+d.i],drafts=draftsOf(o,s.name);if(num(s.estimate))showEstimate(o.id,'',s.name);else if(drafts.length===1)showEstimate(o.id,drafts[0].id,'');else if(drafts.length)estimateActions.objestimates({id:o.id});else newEstimateForm(o.id,d.i)},
 estback:()=>{if(est.back==='object')go('object',est.page);else if(est.back==='sub'){page='sub';draw();scrollTo(0,0)}else go('estimates')},
 estview:d=>{est.client=!!d.v;draw()},
 estline:d=>lineForm(d.i===undefined?undefined:+d.i),
 estwork:d=>{objectId=est.page;openEntry('work',{objectId,work:details[objectId].works.find(w=>w.row===+d.row)})},
 eststate:d=>changeEst(e=>{e.state=d.state}),
 estsetup:()=>{const {e}=currentEstimate();openForm('Настройки сметы',field('Название, его видит заказчик',`<input name="title" value="${esc(e.title||e.sub)}" required autocomplete="off">`)+basisFields(e.basis,num(e.markup))+field('Примечания под сметой, заказчик их видит: что не учтено, сроки, оплата',`<textarea name="terms" rows="3">${esc(e.terms)}</textarea>`)+field('Заметка для себя, заказчик не увидит',`<textarea name="note" rows="3">${esc(e.note)}</textarea>`),async v=>{const markup=readMarkup(v);if(markup!==null&&await changeEst(x=>{Object.assign(x,{title:v.title.trim(),basis:v.basis,markup,terms:v.terms.trim(),note:v.note.trim()})}))closeModals()})},
 estdrop:async()=>{const {e}=currentEstimate();if(confirm(`Удалить черновик «${e.title||e.sub}»?`)&&await changeEst(x=>{x.state='отменена'},`Удалён черновик «${e.title||e.sub}»`))go('estimates')},
 estreopen:async d=>{
  const c=currentEstimate(),e=c.approved.find(x=>x.id===d.est);if(!e)return;
  if(confirm(`Вернуть смету «${e.title||e.sub}» в черновики?\nЕё работы уйдут из денег объекта, пока вы не утвердите снова. Готовность и цены, изменённые после утверждения, не сохранятся.`)&&await enqueue('reopenEstimate',{objectId:c.o.id,estimateId:e.id},`Смета «${e.title||e.sub}» возвращена в черновики`))go('estimates');
 },
 estfull:()=>changeEst(e=>{e.costsFull=e.costsFull==='да'?'':'да'}),
 estapprove:async()=>{
  const {o,e,total}=currentEstimate(),blank=clientLines(e.lines).filter(l=>lineSum(l)===null).length,marked=clientLines(e.lines).filter(l=>isMarked(l)&&lineSum(l)!==null).length;
  if(estPending(e.id))return toast('Смета ещё отправляется, нажмите через несколько секунд');
  if(!total)return toast('В смете нет ни одной цены');
  if(e.basis===BASIS_COST&&!num(e.markup)&&!confirm('Наценки нет, заказчик заплатит только себестоимость. Всё равно продолжить?'))return;
  if(confirm(`Утвердить смету «${e.title||e.sub}» на ${money(total)}?\nСумма войдёт в деньги объекта.${marked?`\nЦен с отметкой «требует согласования»: ${marked}. Утверждайте, только если заказчик с ними согласен.`:''}${blank?`\nСтрок без цены: ${blank}, они в сумму не войдут.`:''}`)&&await enqueue('approveEstimate',{objectId:o.id,estimateId:e.id},`Утверждена смета «${e.title||e.sub}», ${money(total)}`))go('estimates');
 }
};

/* ---------- инструкция ---------- */
const HELP=[
 ['Срочное',['Первый блок на «Главной»: <b>работы</b> и <b>закупки</b> со сроком. Просроченное стоит сверху красным.','<b>Сделали или купили.</b> Нажмите «Выполнено» или «Куплено». До конца дня отметку можно вернуть.','<b>Не успели.</b> Нажмите «Не выполнено» или «Не куплено» и выберите новый день. ERP считает, сколько раз переносили.','<b>Чек.</b> После «Куплено» нажмите «+ Внести чек»: объект и название уже заполнены. Без чека закупка в расходы не идёт.','<b>Добавить.</b> «+ Срочная работа»: выберите работу из списка объекта или напишите новую. Для своих дел, например «взять дрель», выберите «Моё дело»: в работы объекта и в отчёт заказчику оно не попадёт.']],
 ['Каждый день',['<b>Купили что-то.</b> Кнопка «+ Чек» внизу. Сфотографируйте чек, впишите сумму и магазин, выберите объект и работу. Нажмите «Внести».','<b>Рабочий отработал день.</b> Главная, «+ Рабочий день». Выберите рабочего, часы и работу. Ставка подставится сама.','<b>План на завтра.</b> Главная, «+ Запланировать день». В расходы он не идёт. Вечером нажмите «Отработан», и день запишется. «Изменить», если часы другие, «Не вышел», если рабочего не было.','<b>Отдали деньги рабочему.</b> Главная, «+ Выплата».','<b>Заказчик заплатил.</b> Главная, «+ Приход денег».']],
 ['Посмотреть деньги',['На «Главной» четыре цифры. Нажмите на любую, откроется список, из чего она сложилась. Нажмите на строку списка, откроется сама работа: чеки, дни рабочих и оплаты.','<b>Вложено ваших денег:</b> работы, где вы потратили больше, чем получили.','<b>Должны заказчики:</b> утверждённая смета минус оплаты, плюс покупки за заказчика.','<b>Не оплачено поставщикам:</b> счета, которые ещё не закрыты. Оплатили, нажмите «Оплачено».','<b>К выплате рабочим:</b> кому сколько и за какие дни.']],
 ['Объект',['«Объекты», выберите объект. Нажмите на работу, увидите её состав и расходы.','<b>Цена заказчику.</b> Нажмите на строку внутри работы, впишите количество и цену. Пока цены нет, в смете стоит «черновик» или «нет сметы», и прибыль не считается.','<b>Готовность.</b> «Ход работ», откройте работу, нажмите на строку и впишите «Готово, %». Без него промежуточный отчёт считает работу за 0%.']],
 ['Табель',['Кто, где и что делал, по дням. Заполняется сам из записей «Рабочий день».']],
 ['Ход работ',['Все открытые работы: <b>в работе</b>, <b>выполнено, но не оплачено</b>, <b>не начато</b>. Нажмите на работу, увидите её состав, готовность и сколько времени она заняла.','<b>График.</b> Откройте работу, «График, чеки и дни», «Написать этапы»: каждый этап с новой строки, по порядку. Нажмите на этап, чтобы отметить «идёт» или «готово».','<b>Время этапа</b> считается само, если в «Рабочем дне» выбрать этап. Для чужих бригад поставьте дни начала и конца в самом этапе.','<b>В планах:</b> работы, о которых уже знаете, но не решили, как, когда и кто. Кнопка «+ В планы». Когда договоритесь, нажмите «Поставить в работу».']],
 ['Цены',['<b>Цены материалов</b> и <b>Расценки работ</b> в меню слева. Нажмите на строку, впишите новую цену, «Сохранить». Она сразу уйдёт в Google Таблицу.','Готовые сметы от этого не меняются, новая цена пойдёт в следующие.']],
 ['Сметы',['<b>Открытые</b> и <b>Закрытые</b> стоят на разных вкладках. Цвет полоски: жёлтый черновик, синий отправлена, зелёный утверждена, серый закрыта, красный сметы ещё нет.','<b>Требует согласования:</b> красным выделены строки без цены и цены, которые вы ещё не согласовали. Когда согласуете, нажмите на строку, впишите цену и в поле «Цена» выберите «Согласована».','<b>Новая смета:</b> кнопка в «Сметах» или в самом объекте. Выберите работу и добавляйте строки. Работа подсказывается из «Расценок», цена подставляется сама.','<b>Отправить заказчику:</b> откройте смету, «Для заказчика», затем значок «PDF», чтобы открыть, или ящичек со стрелкой вверх, чтобы отправить (почта, Telegram, WhatsApp) или сохранить. Печатать можно из открытого PDF. Состояние сметы от этого не меняется, пометку «отправлена» ставите сами. Ваших расходов и заметок там нет. Накладные и плановые расходы, например 30%, стоят отдельной строкой под итогом.','<b>То, что ещё предстоит:</b> в строке, в поле «Кто видит строку», выберите «под итогом». Заказчик увидит её в блоке «Далее требуется», в сумму она не войдёт.','<b>Перечень работ:</b> напишите в названии двоеточие, например «Работа: резка, установка, покраска». В смете перечень встанет под названием.','<b>Маржа:</b> на вкладке «Для меня» вверху всегда две. <b>Плановая</b> считается по вашим расходам, вписанным в смету. <b>По факту</b> считается по чекам и дням рабочих из учёта. Заказчик их не видит, в PDF их нет.','<b>Расходы для плановой маржи</b> вписывайте одним из двух способов. В строке, поле «Наша себестоимость за единицу». Или отдельной строкой: «+ Строка», «Кто видит строку», «Только я». Одну и ту же сумму дважды не вносите. Когда в «Наших расходах» стоит всё, нажмите под ними «Здесь все расходы на эту смету».','<b>Утвердить</b> нажимайте, когда заказчик согласился. До этого смета в деньги объекта не входит, после этого появится в «Должны заказчики» и в прибыли.','<b>Новый объект:</b> «Объекты», кнопка «+ Новый объект».']],
 ['Отчёты',['<b>Для меня:</b> расходы, прибыль и маржинальность. Заказчику не отправлять.','<b>Для заказчика:</b> работы, цены, готовность и оплаты, без ваших расходов.','<b>Промежуточный:</b> сколько сделано на сегодня. <b>Конечный:</b> все работы как готовые, для расчёта в конце.','В «Что включить» отметьте нужные работы. Значок «PDF» открывает отчёт готовым файлом, ящичек со стрелкой вверх отправляет его или сохраняет.','Нажмите на цифру в столбце «Расход», откроются чеки и дни этой работы. То же в «Объектах». Там же значок «PDF», чтобы напечатать расходы.']],
 ['Если что-то не так',['<b>Нет интернета.</b> Вносите как обычно. Запись подождёт в телефоне и уйдёт сама, сверху будет «Ещё не в таблице».','<b>«Похоже, уже внесено».</b> ERP нашла такой же чек. Если это он, нажмите «Это повтор, удалить».','<b>Ошиблись в записи.</b> Удалить внесённое из ERP нельзя, исправьте строку в Google Таблице объекта.','<b>Цифры старые.</b> Нажмите «Обновить» справа вверху.']]
];
const helpHtml=()=>`<div class="lg-head"><h1>Как пользоваться</h1></div>${HELP.map(([t,rows])=>`<section class="lg-card lg-help"><h2>${t}</h2><ul>${rows.map(x=>`<li>${x}</li>`).join('')}</ul></section>`).join('')}`;

/* ---------- отчёты ---------- */
function chosenSubs(o){const all=o.subs.map(s=>s.name),chosen=report.subs?all.filter(n=>report.subs.has(n)):openSubsOf(o).map(s=>s.name);return o.subs.filter(s=>chosen.includes(s.name))}
// Служебные строки сверки заказчику показываем нейтрально.
const clientWorkName=w=>num(w.sum)<0&&w.status!=='Отменено'?'Корректировка итога':String(w.name).replace(/^(Основная|Доп):\s*/,'');
function clientReport(o){
 const interim=report.stage==='interim',subs=chosenSubs(o),all=subs.length===o.subs.length;const anyPrice=subs.some(s=>o.works.some(w=>w.sub===s.name&&priced(w)));let done=0,received=0,advance=0,estimate=0,unmarked=0,partly=0;const waiting=[];
 const blocks=subs.map(s=>{
  const works=o.works.filter(w=>w.sub===s.name&&(priced(w)||w.status!=='Отменено')),list=works.filter(priced),got=num(s.received),paid=`<td class="r">${got?money(got):'–'}</td>`;
  // Цена не утверждена: заказчик видит работу и свой аванс, но не нашу черновую сумму.
  if(!list.length){waiting.push(s.name);advance+=got;return `<tbody><tr class="sec"><td>${esc(s.name)}</td><td colspan="${!anyPrice?1:interim?5:3}" class="wait">цена согласовывается</td>${paid}</tr></tbody>`}
  if(list.length<works.length)partly+=works.length-list.length;
  received+=got;
  const rows=list.map(w=>{const share=interim?doneShare(w):1,sum=round2(w.sum*share);if(interim&&typeof w.done!=='number'&&w.status!=='Выполнено'&&w.status!=='Отменено')unmarked++;estimate+=w.sum;done+=sum;
   return `<tr><td>${esc(clientWorkName(w))}</td><td class="r">${typeof w.qty==='number'?`${qtyText(w.qty)} ${esc(w.unit)}`:''}</td><td class="r">${typeof w.price==='number'?money(w.price):''}</td><td class="r">${money(w.sum)}</td>${interim?`<td class="r">${pct(share)}</td><td class="r">${money(sum)}</td>`:''}<td></td></tr>`}).join('');
  const total=round2(list.reduce((a,w)=>a+w.sum,0)),ready=round2(list.reduce((a,w)=>a+round2(w.sum*doneShare(w)),0));
  return `<tbody><tr class="sec"><td colspan="3">${esc(s.name)}</td><td class="r">${money(total)}</td>${interim?`<td></td><td class="r">${money(ready)}</td>`:''}${paid}</tr>${rows}</tbody>`}).join('');
 const buys=all||subs.some(s=>s.status!=='закрыто')?tile(o,'Заказчик вернёт'):0,left=round2(done+buys-received),hasPrices=waiting.length<subs.length;
 const warnings=[];
 if(waiting.length)warnings.push(`Нет утверждённой цены: ${waiting.length} из ${subs.length}. Заказчик увидит у них «цена согласовывается». Чтобы появилась сумма, утвердите смету в разделе «Сметы».`);
 if(partly)warnings.push(`В работах с ценой есть строки без цены: ${partly}. В отчёт они не вошли.`);
 if(unmarked)warnings.push(`Не отмечена готовность у работ: ${unmarked}. Они посчитаны как 0%. Отметьте процент в объекте.`);
 if(!interim){const open=subs.filter(s=>s.status!=='закрыто').length;if(open)warnings.push(`Ещё не закрыто работ: ${open}. Конечный отчёт считает их выполненными полностью.`)}
 if(!subs.length)return{html:'',warnings:['Отметьте, что включить в отчёт.']};
 const sums=hasPrices||buys?sumBlock([...(interim&&hasPrices?[['Всего по смете',estimate]]:[]),...(hasPrices?[['Выполнено работ на',done]]:[]),...(buys?[['Куплено за заказчика',buys]]:[]),...(hasPrices?[[waiting.length?'Получено за работы с ценой':'Получено',received]]:[])],[left<0?'Аванс, ещё не закрытый работами':'К оплате',Math.abs(left)]):'';
 return{warnings,html:paperHead(o,interim?'Промежуточный отчёт о выполненных работах':'Конечный отчёт о выполненных работах')+
  `<table${anyPrice?'':' class="short"'}><thead><tr><th>Работа</th>${anyPrice?`<th class="r">Объём</th><th class="r">Цена</th><th class="r">Сумма</th>${interim?'<th class="r">Готово</th><th class="r">Выполнено на</th>':''}`:'<th class="r">Стоимость</th>'}<th class="r">Получено</th></tr></thead>${blocks}</table>`+
  sums+(advance?sumBlock([],['Получено авансом, цена согласовывается',advance]):'')+'<p class="lg-fine">Цены без НДС.</p>'};
}
// Расход в отчёте тоже открывает чеки и дни работы. В PDF остаётся просто цифра.
// Лист расходов по одной работе: чеки, затем дни рабочих, по порядку дат. Только для себя.
function costPaper(o,s,buys,days,rest){
 const sum=rows=>round2(rows.reduce((a,x)=>a+num(x.sum),0)),order=rows=>[...rows].sort((a,b)=>String(a.date||'9').localeCompare(String(b.date||'9'))||a.row-b.row);
 const table=(title,rows,make)=>rows.length?`<table class="compact"><thead><tr><th>${title}</th><th class="r">№</th><th class="r">Дата</th><th class="r">Сумма</th></tr></thead><tbody>${order(rows).map(x=>{const [name,note]=make(x);return `<tr><td>${esc(name)}<small>${esc(note)}</small></td><td class="r">${esc(x.no)}</td><td class="r">${esc(dateText(x.date))}</td><td class="r">${cash(x.sum)}</td></tr>`}).join('')}<tr class="sec"><td colspan="3">Итого</td><td class="r">${money(sum(rows))}</td></tr></tbody></table>`:'';
 return paperHead(o,'Расходы по работе')+`<p>Работа: <b>${esc(s.name)}</b></p>`+
  table('Чеки и подрядчики',buys,x=>[[x.supplier||x.type,x.what].filter(Boolean).join(', '),(x.supplier?x.type:'')+(x.paid==='нет'?`${x.supplier?', ':''}не оплачено`:'')])+
  table('Дни рабочих',days,x=>[x.worker,[`${qtyText(x.days)} дн.`,x.what].filter(Boolean).join(', ')])+
  sumBlock(Math.abs(rest)>.01?[['Остальной расход, без отдельной строки',rest]]:[],['Весь расход',num(s.cost)])+
  '<p class="lg-fine">Внутренний документ, заказчику не отправлять.</p>';
}
function costLink(o,s){const i=byObject(o.id)?.subs.findIndex(x=>x.name===s.name)??-1;return i<0||!num(s.cost)?cash(s.cost):`<button class="lg-cost" data-do="opensub" data-id="${esc(o.id)}" data-i="${i}">${cash(s.cost)}</button>`}
function ownerReport(o){
 const subs=chosenSubs(o),sum=k=>round2(subs.reduce((a,s)=>a+num(s[k]),0)),withPrice=subs.filter(s=>num(s.estimate)),revenue=round2(withPrice.reduce((a,s)=>a+num(s.estimate),0)),profit=round2(withPrice.reduce((a,s)=>a+num(s.profit),0));
 const unpaid=o.expenses.filter(x=>x.paid==='нет'&&subs.some(s=>s.name===x.sub)),warnings=[],no=subs.length-withPrice.length;
 if(no)warnings.push(`Без утверждённой сметы: ${no}. Их расход показан, в прибыль и маржинальность они не входят.`);
 return{warnings,html:paperHead(o,report.stage==='interim'?'Внутренний отчёт, промежуточный':'Внутренний отчёт, конечный')+
  `<table class="tight"><thead><tr><th>Подобъект</th><th class="r">Смета</th><th class="r">Получено</th><th class="r">Рабочие</th><th class="r">Подрядчики</th><th class="r">Материалы</th><th class="r">Расход</th><th class="r">Прибыль</th><th class="r">Маржа</th><th class="r">Вам</th></tr></thead><tbody>${subs.map(s=>{const m=marginOf(s);return `<tr><td>${esc(s.name)}<small>${esc(s.status)}</small></td><td class="r">${num(s.estimate)?cash(s.estimate):num(s.draft)?`<small>черновик</small>${cash(s.draft)}`:'–'}</td>${['received','labour','contractors','materials'].map(k=>`<td class="r">${cash(s[k])}</td>`).join('')}<td class="r">${costLink(o,s)}</td><td class="r">${m===null?'–':cash(s.profit)}</td><td class="r">${m===null?'–':pct(m)}</td><td class="r">${m===null?'–':cash(s.mine)}</td></tr>`}).join('')}</tbody></table>`+
  sumBlock([['Получено',sum('received')],['Весь расход',sum('cost')],['Из него рабочие',sum('labour')],['Не оплачено поставщикам',unpaid.reduce((a,x)=>a+num(x.sum),0)],['Выручка по утверждённым сметам',revenue],['Прибыль по ним',profit],['Маржинальность (прибыль ÷ выручка)',revenue?pct(profit/revenue):'–'],['Доля КБ',round2(withPrice.reduce((a,s)=>a+num(s.kb),0))]],['Вам',round2(withPrice.reduce((a,s)=>a+num(s.mine),0))])};
}
const paperHead=(o,title)=>`<header><div>${esc(state.project.company)}</div><div>${new Date().toLocaleDateString('ru-RU')}</div></header><h1>${title}</h1><p>Объект: <b>${esc(o.title)}</b></p>`;
const sumBlock=(rows,total)=>`<div class="sum">${rows.map(([t,v])=>`<div><span>${t}</span><b>${typeof v==='number'?money(v):v}</b></div>`).join('')}<div class="all"><span>${total[0]}</span><b>${money(total[1])}</b></div></div>`;
const buildReport=()=>{const o=details[report.objectId];return o?(report.audience==='client'?clientReport(o):ownerReport(o)):null};
function reportsHtml(){
 const o=byObject(report.objectId),built=buildReport(),choice=(key,options)=>`<div class="lg-choice">${options.map(([v,t])=>`<button class="${report[key]===v?'active':''}" data-do="set" data-key="${key}" data-value="${v}">${t}</button>`).join('')}</div>`;
 if(!o)return head('Отчёты')+emptyText();
 const chosen=new Set(chosenSubs(o).map(s=>s.name));
 return head('Отчёты',details[report.objectId],built?.html?pdfHtml(o.id,built.html,`${report.audience==='owner'?'Внутренний отчёт':'Отчёт для заказчика'}, ${o.title}`):'')+(built?.html?`<div id="pdfNote">${pdfNote(o.id)}</div>`:'')+
  `<section class="lg-card lg-setup"><label>Объект<select id="reportObject">${objects().filter(x=>!x.problem).map(x=>`<option value="${esc(x.id)}" ${x.id===report.objectId?'selected':''}>${esc(x.title)}</option>`).join('')}</select></label>
  ${choice('audience',[['owner','Для меня, с прибылью'],['client','Для заказчика']])}${choice('stage',[['interim','Промежуточный'],['final','Конечный']])}
  <details ${report.subs?'open':''}><summary>Что включить: ${chosen.size} из ${o.subs.length}</summary><div class="lg-buttons"><button class="secondary" data-do="pick" data-pick="all">Всё</button><button class="secondary" data-do="pick" data-pick="open">В работе</button><button class="secondary" data-do="pick" data-pick="closed">Закрытые</button></div>${o.subs.map((s,i)=>`<label class="lg-check"><input type="checkbox" data-subcheck="${i}" ${chosen.has(s.name)?'checked':''}><span>${esc(s.name)} <small>${esc(s.status)}</small></span></label>`).join('')}</details></section>`+
  (built?`${built.warnings.map(w=>`<div class="lg-note">${esc(w)}</div>`).join('')}${report.audience==='owner'?'<div class="lg-note">Внутренний отчёт: себестоимость и доли. Заказчику не отправлять.</div>':''}${built.html?`<p class="meta lg-swipe">Таблица шире экрана, двигайте её пальцем вбок. В PDF она помещается целиком.</p><div class="lg-paper-wrap"><div class="lg-paper">${built.html}</div></div>`:''}`:emptyText());
}
// Общая печать приложения: на экране отчётов печатаем отчёт, на экране сметы смету.
// Название файла PDF и строка вверху листа берутся из заголовка страницы.
const pageTitle=document.title;window.addEventListener('afterprint',()=>{document.title=pageTitle});
function printTitle(){const c=page==='estimate'&&currentEstimate();if(c)document.title=`Смета, ${c.title}`}
window.ledgerPrint=()=>{if(page!=='reports'&&page!=='estimate')return false;printTitle();$('#printDoc').innerHTML=(page==='estimate'?estimatePaper():buildReport()?.html)||'';return true};

/* ---------- внесение ---------- */
let photo='',form=null;
function openEntry(kind,preset={}){
 if(!overview){toast('Сначала загрузите данные из Google');return}
 photo='';form={kind,...preset};$('#entrySubmit').textContent='Внести';
 const list=active().filter(o=>!o.problem);
 form.objectId=preset.objectId||((page==='object'||page==='sub')&&list.some(o=>o.id===objectId)?objectId:localStorage.getItem('mesogi-last-object'));
 if(!list.some(o=>o.id===form.objectId))form.objectId=list[0]?.id||'';
 $('#entryTitle').textContent={expense:'Чек',day:'Рабочий день',payout:'Выплата рабочему',income:'Приход денег',work:preset.work?'Работа':'Новая работа'}[kind];
 const f=(label,html)=>`<label>${label}${html}</label>`,date=f('Дата',`<input name="date" type="date" value="${today()}" max="${today()}" required>`),sum=f('Сумма, €','<input name="sum" inputmode="decimal" placeholder="0,00" autocomplete="off" required>');
 const objectField=f('Объект',`<select name="objectId">${list.map(o=>`<option value="${esc(o.id)}" ${o.id===form.objectId?'selected':''}>${esc(o.title)}</option>`).join('')}${kind==='expense'?`<option value="${TOOL}">Мелкий инструмент, общий</option>`:''}</select>`),subField='<label id="subField">Подобъект<select name="sub" required></select></label>';
 const workers=Object.keys(people?.rates||{}),recentWorkers=[...new Set((people?.timesheet||[]).map(r=>r.worker))].filter(w=>workers.includes(w)),worker=f('Рабочий',`<select name="worker" required><option value="">Выберите</option>${[...new Set([...recentWorkers,...workers])].map(w=>`<option>${esc(w)}</option>`).join('')}</select>`);
 const suppliers=[...new Set(Object.values(details).flatMap(o=>o.expenses.map(x=>x.supplier)).filter(Boolean))];
 const w=preset.work;
 const known=[...new Set(Object.values(details).flatMap(o=>o.income.map(x=>x.from)).filter(Boolean))],payers=['Заказчик',...known.filter(x=>x!=='Заказчик'),...(known.some(x=>x.startsWith('КБ'))?[]:['КБ'])];
 entryBody.innerHTML={
  expense:()=>`<label class="lg-photo"><input type="file" id="entryPhoto" accept="image/*"><span id="photoText">Сфотографировать чек или выбрать фото</span><img id="photoPreview" alt="" hidden></label><div class="grid2 keep2">${sum}${date}</div>${f('Магазин или подрядчик',`<input name="supplier" list="supplierHints" autocomplete="off" required><datalist id="supplierHints">${suppliers.map(s=>`<option value="${esc(s)}"></option>`).join('')}</datalist>`)}${f('Что купили','<input name="what" autocomplete="off">')}${objectField}${subField}<div class="grid2 keep2">${f('Тип',`<select name="type">${EXPENSE_TYPES.map(t=>`<option>${t}</option>`).join('')}</select>`)}${f('Кто платил','<select name="payer"><option>Олег</option><option>КБ</option><option>Склад</option></select>')}</div><div class="grid2 keep2">${f('Номер чека','<input name="receipt" autocomplete="off">')}${f('Оплачено','<select name="paid"><option value="да">да</option><option value="нет">ещё нет</option></select>')}</div>`,
  day:()=>`${worker}<div class="grid2 keep2">${date.replace(`max="${today()}"`,preset.planned?`max="${today()}"`:`max="${dayShift(today(),30)}"`)}${f('Часов','<select name="hours"><option value="8">8, целый день</option><option value="4">4, полдня</option><option value="2">2</option><option value="6">6</option><option value="10">10</option></select>')}</div>${objectField}${subField}<label id="stageField" hidden>Этап<select name="stage"></select></label>${f('Что делал','<input name="what" autocomplete="off">')}<p class="meta" id="planHint" hidden>Это план. В расходы он не идёт, пока вы не отметите день отработанным на «Главной».</p>`,
  payout:()=>`${worker}<div class="grid2 keep2">${sum}${date}</div>${f('За какой период','<input name="period" autocomplete="off" placeholder="например, 19–25.12">')}<label class="lg-check"><input type="checkbox" name="signed"><span>Подпись получена</span></label>`,
  income:()=>`<div class="grid2 keep2">${sum}${date}</div>${objectField}${subField}${f('От кого',`<select name="from">${payers.map(x=>`<option>${esc(x)}</option>`).join('')}</select>`)}${f('За что','<input name="what" autocomplete="off" placeholder="аванс, платёж, наличные">')}`,
  work:()=>`${w?`<p class="meta">${esc(w.sub)}</p>`:objectField+subField}${f('Работа',`<input name="name" value="${esc(w?.name)}" required autocomplete="off">`)}<div class="grid3 keep3">${f('Кол-во',`<input name="qty" inputmode="decimal" value="${w&&typeof w.qty==='number'?String(w.qty).replace('.',','):''}">`)}${f('Ед.',`<input name="unit" value="${esc(w?.unit)}">`)}${f('Цена, €',`<input name="price" inputmode="decimal" value="${w&&typeof w.price==='number'?String(w.price).replace('.',','):''}">`)}</div><div class="grid2 keep2">${f('Статус',`<select name="status">${WORK_STATUSES.map(s=>`<option ${s===(w?.status||'В работе')?'selected':''}>${s}</option>`).join('')}</select>`)}${f('Готово, %',`<input name="done" inputmode="numeric" value="${w&&typeof w.done==='number'?Math.round(w.done*100):''}" placeholder="0–100">`)}</div><p class="meta">Цена заказчику без НДС. Она сразу попадает в «Смету» объекта.</p>`
 }[kind]();
 if(preset.plan)entryBody.querySelector('[name=date]').value=dayShift(today(),1);
 if(preset.planned){const p=preset.planned,hours=entryBody.querySelector('[name=hours]');if(![...hours.options].some(x=>+x.value===num(p.hours)))hours.add(new Option(qtyText(p.hours),p.hours));hours.value=String(p.hours);entryBody.querySelector('[name=date]').value=p.date;entryBody.querySelector('[name=what]').value=p.what}
 if(preset.worker)entryBody.querySelector('[name=worker]').value=preset.worker;
 if(preset.what)entryBody.querySelector('[name=what]').value=preset.what;
 if(preset.sum)entryBody.querySelector('[name=sum]').value=String(preset.sum).replace('.',',');
 fillSubs();markPlan();closeModals();modal.classList.add('open');modal.scrollTop=0;
 if(form.objectId&&entryBody.querySelector('[name=objectId]'))recallObject(form.objectId);
}
function fillSubs(){
 const select=entryBody.querySelector('[name=sub]');if(!select)return;
 const field=$('#subField'),id=entryBody.querySelector('[name=objectId]').value,tool=id===TOOL;
 field.classList.toggle('hidden',tool);select.required=!tool&&!form.anySub;if(tool)return;
 const o=byObject(id),names=openSubsOf(o).map(s=>s.name);
 if(form.kind==='income'&&(o.tiles||[]).some(t=>t.label===ADVANCE))names.unshift(ADVANCE);
 const buys=form.kind==='expense'&&(o.tiles||[]).some(t=>t.label.startsWith('Заказчик вернёт'));
 select.innerHTML=(names.length===1&&!buys&&!form.anySub?'':`<option value="">${form.anySub?'Ещё не решено':'Выберите'}</option>`)+subOptions(id,names)+(buys?'<option value="#client">Куплено за заказчика, он вернёт</option>':'');
 fillStages();
}
// Этап спрашиваем только у работы, где есть график.
function fillStages(){
 const box=$('#stageField');if(!box)return;
 const id=entryBody.querySelector('[name=objectId]').value,sub=entryBody.querySelector('[name=sub]').value,list=details[id]?stagesOf(details[id],sub):[],select=box.querySelector('select'),was=select.value||form.stage;
 box.hidden=!list.length;select.innerHTML='<option value="">Не указан</option>'+list.map(s=>`<option ${s.name===was?'selected':''}>${esc(s.name)}</option>`).join('');
}
// Работы, на которые недавно записывали дни, чеки или план, стоят первыми.
function recentSubs(id){
 const last=new Map(),from=dayShift(today(),-30),title=objects().find(o=>o.id===id)?.title,see=(sub,date)=>{if(date>=from&&date>(last.get(sub)||''))last.set(sub,date)};
 (people?.timesheet||[]).filter(x=>x.object===title).forEach(x=>see(x.sub,x.date));plans().filter(x=>x.object===title).forEach(x=>see(x.sub,x.date));
 (details[id]?.days||[]).forEach(x=>see(x.sub,x.date));(details[id]?.expenses||[]).forEach(x=>see(x.sub,x.date));
 return [...last].sort((a,b)=>b[1].localeCompare(a[1])).map(x=>x[0]);
}
function subOptions(id,names){
 const option=n=>`<option ${n===form.sub?'selected':''}>${esc(n)}</option>`,first=recentSubs(id).filter(n=>names.includes(n)).slice(0,6),rest=names.filter(n=>!first.includes(n));
 return first.length&&rest.length?`<optgroup label="Недавние">${first.map(option).join('')}</optgroup><optgroup label="Остальные">${rest.map(option).join('')}</optgroup>`:names.map(option).join('');
}
// Чеки объекта, который ещё не открывали, берём из сохранённой копии, чтобы и они подняли работу вверх.
async function recallObject(id){
 if(id===TOOL||details[id])return;
 const job=form,saved=await cacheGet('object:'+id);if(!saved||details[id])return;
 details[id]=saved;
 if(form===job&&modal.classList.contains('open')&&entryBody.querySelector('[name=objectId]')?.value===id&&!entryBody.querySelector('[name=sub]').value)fillSubs();else if(form===job)fillStages();
}
async function readPhoto(file){
 const img=await createImageBitmap(file,{imageOrientation:'from-image'}),k=Math.min(1,1600/Math.max(img.width,img.height)),c=document.createElement('canvas');
 c.width=Math.round(img.width*k);c.height=Math.round(img.height*k);c.getContext('2d').drawImage(img,0,0,c.width,c.height);return c.toDataURL('image/jpeg',.72);
}
async function submitEntry(){
 if(form.submit)return form.submit(Object.fromEntries(new FormData($('#entryForm'))));
 const v=Object.fromEntries(new FormData($('#entryForm'))),kind=form.kind,sum=round2(parseNum(v.sum));
 if('sum' in v&&!(sum>0))return toast('Укажите сумму');
 const o=v.objectId&&byObject(v.objectId),place=[o?.title,v.sub==='#client'?'за заказчика':v.sub].filter(Boolean).join(', ');let action,entry,label;
 if(kind==='expense'){
  const where=v.objectId===TOOL?TOOL:v.sub==='#client'?'clientBuy':'expense';
  action='addExpense';entry={place:where,objectId:where===TOOL?'':v.objectId,sub:where==='expense'?v.sub:'',date:v.date,sum,supplier:v.supplier,what:v.what,type:v.type,payer:v.payer,paid:v.paid==='да',receipt:v.receipt,photo};if(form.buyId)entry.buyId=form.buyId;
  label=`Чек ${v.supplier}, ${money(sum)}, ${where===TOOL?'мелкий инструмент':place}`;
 }else if(kind==='day'){const plan=v.date>today();action=plan?'addPlan':'addDay';entry={worker:v.worker,date:v.date,hours:+v.hours,objectId:v.objectId,sub:v.sub,what:v.what};if(v.stage)entry.stage=v.stage;if(form.planned)entry.planId=form.planned.id;label=`${plan?'План':'День'} ${v.worker}, ${dateText(v.date)}, ${v.hours} ч, ${place}`}
 else if(kind==='payout'){action='addPayout';entry={worker:v.worker,sum,date:v.date,period:v.period,signed:!!v.signed};label=`Выплата ${v.worker}, ${money(sum)}`}
 else if(kind==='income'){action='addIncome';entry={sum,date:v.date,objectId:v.objectId,sub:v.sub,from:v.from,what:v.what};label=`Приход ${money(sum)}, ${place}`}
 else{
  const w=form.work,has=x=>String(x??'').trim()!=='',next={name:v.name.trim(),unit:v.unit.trim(),status:v.status};
  if(has(v.qty))next.qty=parseNum(v.qty);if(has(v.price))next.price=parseNum(v.price);if(has(v.done))next.done=parseNum(v.done)/100;
  if(next.status==='Выполнено'&&!has(v.done))next.done=1;
  if(next.done<0||next.done>1)return toast('Готовность от 0 до 100');
  if(('qty' in next)!==('price' in next))return toast('Для суммы нужны и количество, и цена');
  if(w){Object.keys(next).forEach(k=>{if(next[k]===w[k])delete next[k]});if(!Object.keys(next).length){closeModals();return}
   action='updateWork';entry={...next,objectId,no:w.no,was:w.name};label=`Работа № ${w.no}, ${w.name}`}
  else{action='addWork';entry={...next,objectId:v.objectId,sub:v.sub};label=`Новая работа ${v.name}, ${place}`}
 }
 if(v.objectId&&v.objectId!==TOOL)localStorage.setItem('mesogi-last-object',v.objectId);
 if(await enqueue(action,entry,label))closeModals();
}
$('#entryForm').onsubmit=e=>{e.preventDefault();const b=$('#entrySubmit');if(b.disabled)return;b.disabled=true;submitEntry().finally(()=>{b.disabled=false})};
entryBody.addEventListener('change',async e=>{
 if(e.target.name==='objectId'){if(!$('#subField'))return;fillSubs();return recallObject(e.target.value)}
 if(e.target.name==='sub')return fillStages();
 if(e.target.name==='date')return markPlan();
 if(e.target.id!=='entryPhoto'||!e.target.files[0])return;
 const button=$('#entrySubmit');button.disabled=true;
 try{photo=await readPhoto(e.target.files[0]);const img=$('#photoPreview');img.src=photo;img.hidden=false;$('#photoText').textContent='Фото приложено. Нажмите, чтобы заменить'}
 catch(err){console.warn(err);photo='';toast('Фото не читается, выберите другое')}finally{button.disabled=false}
});

/* ---------- нажатия ---------- */
const actions={
 refresh,settings:openSyncSettings,
 add:d=>{const sub=d.sub!==undefined?byObject(objectId).subs[+d.sub].name:undefined;openEntry(d.kind,sub?{objectId,sub}:{worker:d.worker,sum:d.sum})},
 object:d=>go('object',d.id),opensub:d=>openSub(d.id,+d.i),buys:d=>{go('object',d.id);objectTab='money';draw()},home:()=>go('home'),drill:d=>openDrill(d.key,d.id),closed:()=>{showClosed=!showClosed;draw()},
 tab:d=>{objectTab=d.tab;draw()},
 sub:d=>{const n=byObject(objectId).subs[+d.i].name;openSubs.has(n)?openSubs.delete(n):openSubs.add(n);draw()},
 work:d=>openEntry('work',{objectId,work:details[objectId].works.find(w=>w.row===+d.row)}),
 paid:d=>{const id=d.object||objectId,x=details[id].expenses.find(r=>r.row===+d.row);if(confirm(`Отметить оплаченным: ${x.supplier}, ${money(x.sum)}?`))enqueue('setPaid',{objectId:id,no:x.no,sum:x.sum},`Оплачен чек ${x.no}, ${x.supplier}, ${money(x.sum)}`)},
 reports:()=>go('reports'),report:d=>{report.objectId=d.id;report.subs=null;go('reports')},
 set:d=>{report[d.key]=d.value;draw()},
 pick:d=>{const o=byObject(report.objectId);report.subs=new Set(o.subs.filter(s=>d.pick==='all'||(s.status==='закрыто')===(d.pick==='closed')).map(s=>s.name));draw()},
 price:d=>{const works=d.kind==='works',x=d.id?byId(state.library[d.kind],d.id):null;works?openLibraryWorkEditor(x):openMaterialEditor(x)},
 openjournal:()=>go('journal'),moredays:()=>{journal.days+=14;draw()},
 progress:d=>{objectId=d.id;openEntry('work',{objectId,work:details[objectId].works.find(w=>w.row===+d.row)})},
 ...estimateActions,...pdfActions,...planActions,...urgentActions,...flowActions,
 force:d=>decide(d.id,true),
 drop:d=>{const x=outbox.find(i=>i.id===d.id);if(x&&(x.state==='twin'||confirm(`Удалить запись, не внося в таблицу?\n${x.label}`)))decide(d.id,false)}
};
view.addEventListener('click',e=>{const b=e.target.closest('[data-do]');if(b&&!b.disabled)actions[b.dataset.do](b.dataset)});
view.addEventListener('input',e=>{if(e.target.id==='expenseSearch'){expenseSearch=e.target.value;draw()}if(e.target.id==='priceSearch'){priceSearch=e.target.value;draw()}if(e.target.id==='urgentWhy')urgent.why=e.target.value;if(e.target.id==='urgentDate')urgent.date=e.target.value});
view.addEventListener('change',e=>{
 if(e.target.id==='journalObject'){journal.objectId=e.target.value;journal.days=14;draw();loadJournal()}
 if(e.target.id==='estObject'){est.objectId=e.target.value;draw();loadEstimates()}
 if(e.target.id==='reportObject'){report.objectId=e.target.value;report.subs=null;draw();openObject(report.objectId)}
 if(e.target.dataset.subcheck!==undefined){const o=byObject(report.objectId),name=o.subs[+e.target.dataset.subcheck].name;report.subs=new Set(chosenSubs(o).map(s=>s.name));e.target.checked?report.subs.add(name):report.subs.delete(name);draw()}
});
$$('[data-page]').forEach(a=>a.addEventListener('click',e=>{e.preventDefault();go(a.dataset.page)}));
$('#bottomAdd').onclick=()=>openEntry('expense');
window.addEventListener('online',()=>{draw();send().then(()=>loadOverview())});
window.addEventListener('offline',draw);
// Вернулись в приложение: отправляем накопленное и обновляем цифры, если им больше минуты.
document.addEventListener('visibilitychange',()=>{if(document.hidden)return;send().then(()=>{if(Date.now()-Date.parse(overview?.updatedAt||0)>60000)refresh()})});
setInterval(()=>{if(!document.hidden&&outbox.some(x=>x.state==='wait'))send()},30000);
window.ledgerReload=refresh;

(async()=>{
 draw();
 const [o,p,items]=await Promise.all([cacheGet('overview'),cacheGet('people'),store('outbox','readonly',s=>s.getAll()).catch(()=>[])]);
 overview=overview||o||null;people=people||p||null;outbox=[...(items||[]),...outbox].sort((a,b)=>a.createdAt-b.createdAt);
 draw();await send();await refresh();
})();
})();
