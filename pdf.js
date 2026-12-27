// Файл PDF из документа на экране: сметы (docPaper в ledger.js) или отчёта (paperHead), поэтому PDF всегда совпадает с ним.
(()=>{
const LIBS=['/vendor/pdfmake.min.js','/vendor/pdf-fonts.js'];
const INK='#1d2433',GREY='#5b6575',LINE='#cfd6e2',RED='#b32222',PINK='#fdeaea',BAND='#eef1f5';
const WIDTH=595.28-2*40;
let libs=null;
const loadScript=src=>new Promise((resolve,reject)=>{const s=document.createElement('script');s.src=src;s.onload=resolve;s.onerror=()=>{s.remove();reject(new Error('Не загрузился '+src))};document.head.append(s)});
const load=()=>libs||=(async()=>{for(const src of LIBS)await loadScript(src)})().catch(e=>{libs=null;throw e});
const text=node=>(node?.textContent||'').replace(/\s+/g,' ').trim();
const lines=node=>[...node.childNodes].map(n=>n.nodeName==='BR'?'\n':n.textContent).join('');
// Ячейка: название, пометка в той же строке, перечень работ мелко под названием.
function cell(td,style){
 const parts=td.querySelector('.doc-parts'),tag=td.querySelector('small:not(.doc-parts)');
 const name=text({textContent:[...td.childNodes].filter(n=>n!==parts&&n!==tag).map(n=>n.textContent).join('')});
 const main={text:tag?[name+' ',{text:text(tag),fontSize:8,bold:true}]:name,alignment:td.classList.contains('r')?'right':'left',...style};
 return parts?{stack:[main,{text:text(parts),fontSize:8,color:style.color===RED?RED:GREY,margin:[0,2,0,0]}],fillColor:style.fillColor}:main;
}
function table(el,widths,marginTop=0){
 const heads=[...el.querySelectorAll('thead tr')],body=[];
 for(const tr of el.querySelectorAll('tr')){
  const has=x=>tr.classList.contains(x),style=heads.includes(tr)?{fontSize:9,color:GREY}:has('sec')?{bold:true,fillColor:BAND}:has('room')?{bold:true}:has('pend')?{color:RED,fillColor:PINK}:{},row=[];
  for(const td of tr.cells){row.push({...cell(td,style),colSpan:td.colSpan,noWrap:td.classList.contains('r')||td.cellIndex>1});for(let i=1;i<td.colSpan;i++)row.push({})}
  body.push(row);
 }
 return{table:{headerRows:heads.length,dontBreakRows:true,widths,body},margin:[0,marginTop,0,0],
  layout:{hLineWidth:i=>i===0?0:i===heads.length?1:.5,hLineColor:i=>heads.length&&i===heads.length?INK:LINE,vLineWidth:()=>0,paddingLeft:()=>5,paddingRight:()=>5,paddingTop:()=>4,paddingBottom:()=>4}};
}
function sums(el){
 const rows=[...el.children],all=rows.findIndex(x=>x.classList.contains('all'));
 return{unbreakable:true,margin:[WIDTH*.42,12,0,0],table:{widths:['*','auto'],body:rows.map((x,i)=>[text(x.children[0]),{text:text(x.children[1]),bold:true,alignment:'right',noWrap:true}].map(c=>i===all?{...(c.text?c:{text:c}),fontSize:13,bold:true}:c))},
  layout:{hLineWidth:i=>i===all?1.5:0,hLineColor:()=>INK,vLineWidth:()=>0,paddingLeft:()=>0,paddingRight:()=>5,paddingTop:()=>4,paddingBottom:()=>4}};
}
// Отчёты: своя шапка и таблица, вид как на экране.
function reportCell(td,style){
 const parts=[...td.childNodes].map(n=>n.nodeName==='SMALL'?{text:text(n),fontSize:style.small,color:GREY}:{text:text(n)}).filter(x=>x.text);
 return{...style,stack:parts.length?parts:[''],alignment:td.classList.contains('r')?'right':'left',noWrap:td.classList.contains('r')};
}
// Плотная таблица расходов: пометка в той же строке, номера и даты мельче.
function compactTable(el){
 const body=[...el.querySelectorAll('tr')].map(tr=>{
  const sec=tr.classList.contains('sec'),bold=sec||tr.parentNode.nodeName==='THEAD',row=[];
  for(const td of tr.cells){
   const note=text(td.querySelector('small')),name=text({textContent:[...td.childNodes].filter(n=>n.nodeName!=='SMALL').map(n=>n.textContent).join('')}),right=td.classList.contains('r');
   row.push({text:note?[name+'  ',{text:note,fontSize:6.5,color:GREY}]:name,colSpan:td.colSpan,fontSize:!bold&&[1,2].includes(td.cellIndex)?6.5:8,bold,alignment:right?'right':'left',noWrap:right,...(sec?{fillColor:BAND}:{})});
   for(let i=1;i<td.colSpan;i++)row.push({});
  }
  return row;
 });
 return{table:{headerRows:1,dontBreakRows:true,widths:['*','auto','auto','auto'],body},margin:[0,8,0,0],
  layout:{hLineWidth:i=>i===0?0:.5,hLineColor:i=>i===1?INK:LINE,vLineWidth:()=>0,paddingLeft:()=>4,paddingRight:()=>4,paddingTop:()=>1.5,paddingBottom:()=>1.5}};
}
function reportTable(el){
 if(el.classList.contains('compact'))return compactTable(el);
 const tight=el.classList.contains('tight'),pad=tight?3:5,body=[];
 for(const tr of el.querySelectorAll('tr')){
  const headRow=tr.parentNode.nodeName==='THEAD',row=[];
  for(const td of tr.cells){row.push({...reportCell(td,{fontSize:tight?7:9.5,small:tight?6:8,...(headRow||tr.classList.contains('sec')?{bold:true}:{}),...(tr.classList.contains('sec')?{fillColor:BAND}:{})}),colSpan:td.colSpan});for(let i=1;i<td.colSpan;i++)row.push({})}
  body.push(row);
 }
 return{table:{headerRows:1,dontBreakRows:true,widths:body[0].map((_,i)=>i?'auto':'*'),body},margin:[0,10,0,0],
  layout:{hLineWidth:i=>i===0?0:.5,hLineColor:i=>i===1?INK:LINE,vLineWidth:()=>0,paddingLeft:()=>pad,paddingRight:()=>pad,paddingTop:()=>4,paddingBottom:()=>4}};
}
function reportContent(root){
 return [...root.children].map(el=>{
  if(el.matches('header'))return{columns:[{text:text(el.children[0]),bold:true},{text:text(el.children[1]),bold:true,alignment:'right'}]};
  if(el.matches('h1'))return{text:text(el),fontSize:17,bold:true,margin:[0,12,0,4]};
  if(el.matches('table'))return reportTable(el);
  if(el.matches('.sum'))return sums(el);
  if(el.matches('p.lg-fine'))return{text:text(el),fontSize:8.5,color:GREY,margin:[0,10,0,0]};
  if(el.matches('p'))return{text:[...el.childNodes].map(n=>({text:n.textContent,bold:n.nodeName==='B'}))};
  throw new Error('Неизвестная часть отчёта: '+el.nodeName);
 });
}
function content(doc){
 const out=[],fine=(el,top=8)=>({text:text(el),fontSize:8.5,color:GREY,margin:[0,top,0,0]});
 for(const el of doc.children){
  if(el.matches('.doc-head'))out.push({columns:[{text:text(el.querySelector('h1')),fontSize:19,bold:true},{text:text(el.querySelector('span')),width:'auto',margin:[0,8,0,0]}]},{canvas:[{type:'line',x1:0,y1:6,x2:WIDTH,y2:6,lineWidth:2,lineColor:INK}],margin:[0,0,0,10]});
  else if(el.matches('.doc-facts'))out.push({columns:[...el.children].map(x=>({stack:[{text:text(x.children[0]),fontSize:9,color:GREY},{text:text(x.children[1]),fontSize:12,bold:true}]})),columnGap:12,margin:[0,0,0,12]});
  else if(el.matches('table'))out.push(table(el,[20,'*','auto','auto','auto','auto']));
  else if(el.matches('.sum'))out.push(sums(el));
  else if(el.matches('.doc-later'))out.push({unbreakable:true,margin:[0,18,0,0],stack:[{text:text(el.querySelector('h2')),fontSize:12,bold:true},table(el.querySelector('table'),['*','auto'],4),fine(el.querySelector('.lg-fine'),6)]});
  else if(el.matches('.doc-end')){
   const terms=el.querySelector('.doc-terms'),signs=el.querySelector('.doc-signs'),stack=[];
   if(terms)stack.push({text:text(terms.querySelector('b')),bold:true,margin:[0,16,0,3]},{text:lines(terms.querySelector('p'))});
   stack.push(fine(el.querySelector('.lg-fine'),10));
   if(signs)stack.push({columns:[...signs.children].map(x=>({stack:[{canvas:[{type:'line',x1:0,y1:0,x2:(WIDTH-36)/2,y2:0,lineWidth:1,lineColor:INK}]},{text:text(x),fontSize:9,color:GREY,margin:[0,4,0,0]}]})),columnGap:36,margin:[0,46,0,0]});
   out.push({unbreakable:true,stack});
  }
  else throw new Error('Неизвестная часть документа: '+el.className);
 }
 return out;
}
// Возвращает File: его можно открыть, скачать и отправить.
window.makePdf=async(html,title)=>{
 await load();
 const box=document.createElement('template');box.innerHTML=html;const doc=box.content.querySelector('.doc');
 const definition={pageSize:'A4',pageMargins:[40,36,40,44],info:{title},language:'ru',content:doc?content(doc):reportContent(box.content),
  defaultStyle:{font:'Roboto',fontSize:10,color:INK,lineHeight:1.1},
  footer:(page,pages)=>pages>1?{text:`Страница ${page} из ${pages}`,alignment:'center',fontSize:8,color:GREY,margin:[0,14,0,0]}:null};
 const fonts={Roboto:{normal:'Roboto-Regular.ttf',bold:'Roboto-Medium.ttf'}};
 const blob=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('PDF готовится слишком долго')),30000);try{pdfMake.createPdf(definition,null,fonts).getBlob(b=>{clearTimeout(timer);resolve(b)})}catch(e){clearTimeout(timer);reject(e)}});
 return new File([blob],title.replace(/[\\/:*?"<>|\u0000-\u001f]+/g,' ').replace(/\s+/g,' ').trim()+'.pdf',{type:'application/pdf'});
};
})();
