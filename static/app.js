(function(){
  'use strict';
  const $=id=>document.getElementById(id);
  const CSRF=document.querySelector('meta[name=csrf]').content;
  const ROLE=document.body.dataset.role;
  const ADMIN=ROLE==='admin';
  const fmt=n=>(Math.round((+n||0)*100)/100).toLocaleString('en-US');
  const setStatus=(t,err)=>{const s=$('status');s.textContent=t;s.classList.toggle('err',!!err)};
  const MIN_CLIENTS=20, PRESETS=[10,20,30];
  const current='pool';  // صندوق واحد مشترك

  let S={rate:30,share:50,stock:0,totalCap:0,partners:[],clients:[],expenses:[],tabby:[],payouts:[],draws:[],me:null};
  let tab=null, extra=0, loaded=false;

  /* ---------- api ---------- */
  async function api(method,url,body){
    const opt={method,headers:{'X-CSRF':CSRF},credentials:'same-origin'};
    if(body instanceof FormData) opt.body=body;
    else if(body!==undefined){opt.headers['Content-Type']='application/json';opt.body=JSON.stringify(body)}
    const r=await fetch(url,opt);
    if(r.status===401){location.href='/login';throw new Error('login')}
    let j=null;try{j=await r.json()}catch(e){}
    if(!r.ok) throw new Error((j&&j.error)||'تعذّر الحفظ، حاول مرة أخرى');
    return j;
  }
  async function load(){
    try{
      const j=await api('GET','/api/state');
      S={rate:j.rate??30,share:j.share??50,stock:+j.stock||0,totalCap:+j.total_capital||0,partners:j.partners||[],clients:j.clients||[],expenses:j.expenses||[],tabby:j.tabby||[],payouts:j.tabby_payouts||[],draws:j.draws||[],me:j.me||null};
      sortPartners();
      if(!loaded){loaded=true;setStatus(!ADMIN&&!S.me?'لم يُربط حسابك بشريك بعد. تواصل مع صاحب الدفتر.':'البيانات محدّثة',!ADMIN&&!S.me)}
      refresh();
    }catch(e){if(e.message!=='login')setStatus('تعذّر تحميل البيانات، تأكد من الاتصال',true)}
  }
  const queue=new Map();
  function run(key,fn){
    const p=(queue.get(key)||Promise.resolve()).catch(()=>{}).then(fn)
      .then(r=>{setStatus('تم الحفظ');return r},e=>{setStatus(e.message,true);throw e});
    queue.set(key,p);setStatus('جارٍ الحفظ…');return p;
  }

  /* ---------- helpers ---------- */
  function sortPartners(){S.partners.sort((a,b)=>(+b.capital||0)-(+a.capital||0)||(a.order||0)-(b.order||0)||a.id-b.id)}
  const sumCap=()=>S.partners.reduce((a,x)=>a+(+x.capital||0),0);
  const clientsOf=()=>S.clients;
  const clientAt=(_,slot)=>S.clients.find(c=>c.slot===slot);
  const pctOf=cap=>S.totalCap?cap/S.totalCap:0;
  const pctTxt=cap=>Math.round(pctOf(cap)*1000)/10+'٪';
  const BOND_FEE=75,BOND_FEE_CLIENT=35;   // رسم السند من الصندوق، ويسترد من العميل 35 مع السداد
  function pool(){
    let taken=0,due=0,paid=0,out=0,n=0,gross=0,grossPaid=0,fees=0,paidFees=0,bonds=0,bondsPaid=0;
    for(const c of S.clients){if(!(c.name||c.taken||c.due))continue;n++;const t=+c.taken||0,d=+c.due||0;taken+=t;due+=d;
      const g=c.taken!=null?d-t:0;gross+=g;const hasFee=c.fee!=null;if(hasFee){bonds++;fees+=+c.fee}
      if(c.paid){paid+=d;grossPaid+=g;if(hasFee){bondsPaid++;paidFees+=+c.fee}}else out+=t}
    let exAmt=0,exBack=0,exDone=0;for(const e of S.expenses){exAmt+=+e.amount||0;exBack+=+e.back||0;if(e.returned)exDone+=+e.back||0}
    const exNet=exAmt-exBack;
    let tbP=0,tbC=0,tbOut=0,tbWait=0;for(const t of S.tabby){tbP+=+t.profit||0;if(t.received)tbC+=+t.profit||0;else{tbOut+=+t.out||0;tbWait+=+t.payout||0}}
    return {n,taken,due,paid,out,gross,bondFees:fees,fees:fees+exNet,profit:gross-fees-exNet+tbP,collected:grossPaid-paidFees-exNet+tbC,
      tbN:S.tabby.length,tbP,tbC,tbOut,tbWait,
      bonds,feePaid:bonds*BOND_FEE,feeBack:bondsPaid*BOND_FEE_CLIENT,feeWait:(bonds-bondsPaid)*BOND_FEE_CLIENT,
      exAmt,exDone,exWait:exBack-exDone,exNet,exOut:exAmt-exDone};
  }
  const today=()=>new Date(Date.now()+3*3600e3).toISOString().slice(0,10);
  const isLate=c=>!c.paid&&c.dueDate&&c.dueDate<today();
  const dateTxt=d=>d?d.split('-').reverse().join('/'):'';
  function waLink(phone){
    let d=String(phone||'').replace(/\D/g,'');if(!d) return '';
    if(d.startsWith('00')) d=d.slice(2);
    if(d.startsWith('05')) d='966'+d.slice(1); else if(d.startsWith('5')&&d.length===9) d='966'+d;
    return 'https://wa.me/'+d;
  }
  function field(cls,type,val,ph,onSave){
    const i=document.createElement('input');i.type=type;i.className=cls;i.value=val??'';if(ph&&ADMIN)i.placeholder=ph;
    if(type==='number'){i.inputMode='decimal';i.step='any';i.min='0'}
    if(!ADMIN){i.readOnly=true;i.tabIndex=-1}
    i.addEventListener('change',()=>onSave(type==='number'?(i.value===''?null:+i.value):i.value.trim()));
    return i;
  }
  function setVal(i,v){if(document.activeElement!==i) i.value=v??''}
  const td=x=>{const c=document.createElement('td');if(x)c.append(x);return c};
  function armed(btn,label,confirmLabel,fn){
    let on=false;
    btn.addEventListener('click',()=>{
      if(!on){on=true;btn.textContent=confirmLabel;setTimeout(()=>{if(on){on=false;btn.textContent=label}},3500);return}
      on=false;btn.textContent=label;fn();
    });
  }

  /* ---------- summary ---------- */
  function rows(list){
    const box=$('sum-rows');box.replaceChildren();
    for(const [k,v,cls,kind] of list){
      const r=document.createElement('div');r.className='row'+(kind?' '+kind:'');
      const a=document.createElement('span');a.className='k';a.textContent=k;
      const b=document.createElement('span');b.className='val num'+(cls?' '+cls:'');if(v instanceof Node)b.append(v);else b.textContent=v;
      r.append(a,b);box.append(r);
    }
  }
  function kpis(list){
    const box=$('kpis');box.hidden=!list.length;box.replaceChildren(...list.map(([l,v,c])=>{const d=document.createElement('div');d.className='kpi';
      const a=document.createElement('span');a.textContent=l;const b=document.createElement('b');b.className='num '+c;b.textContent=v;d.append(a,b);return d}));
  }
  function header(label,val){
    document.querySelector('.bal span').textContent=label;
    const hb=$('hb');hb.replaceChildren(fmt(val));const c=document.createElement('span');c.className='cur';c.textContent='ريال';hb.append(c);
    hb.classList.toggle('neg',val<0);
  }
  function renderDraws(){
    const tb=$('dr-list');if(!tb)return;tb.replaceChildren();
    $('dr-pill').textContent=S.draws.length?S.draws.length+' عملية':'لا شيء';
    if(!S.draws.length){const tr=document.createElement('tr');const c=td();c.colSpan=5;c.className='empty';c.textContent='لا سحوبات ولا توزيعات بعد.';tr.append(c);tb.append(tr)}
    for(const w of S.draws){
      const tr=document.createElement('tr');
      const dt=td();dt.className='num';dt.textContent=dateTxt(w.at);
      const k=td();k.textContent=w.who==='partners'?'توزيع على الشركاء':'سحب من ربحي';
      const a=td();a.className='num';a.textContent=fmt(w.amount);
      const n=td();n.textContent=w.note;
      const del=document.createElement('button');del.type='button';del.className='del';del.textContent='✕';del.setAttribute('aria-label','حذف');
      armed(del,'✕','تأكيد الحذف',()=>run('w'+w.id,()=>api('DELETE','/api/draw/'+w.id)).then(load));
      tr.append(dt,k,a,n,td(del));tb.append(tr);
    }
  }
  if($('dr-form'))$('dr-form').addEventListener('submit',ev=>{ev.preventDefault();
    const amount=+$('dr-amount').value||0;if(!amount){$('dr-err').textContent='اكتب المبلغ';return}
    $('dr-err').textContent='';
    run('drnew',()=>api('POST','/api/draw',{who:$('dr-who').value,amount,note:$('dr-note').value.trim(),at:$('dr-date').value||today()}))
      .then(()=>{$('dr-amount').value='';$('dr-note').value='';load()},e=>{$('dr-err').textContent=e.message});
  });
  function renderSummary(){
    if(ADMIN){
      const p=pool();const ps=Math.round(p.profit*S.share)/100;
      $('sum-title').textContent='كشف حساب الصندوق';$('sum-pill').textContent=p.n+' عميل';
      let tbCards=0,tbFirst=0;for(const t of S.tabby)if(!t.received){tbCards+=+t.cards||0;tbFirst+=+t.first||0}
      let mFirst=0,mBond=0,mOther=0;for(const e of S.expenses){const o=(+e.amount||0)-(e.returned?(+e.back||0):0);if(e.kind==='bond')mBond+=o;else if(e.kind==='other')mOther+=o;else mFirst+=o}
      const bondCash=p.feePaid-p.feeBack+mBond, firstCash=tbFirst+mFirst;
      const cardsOut=p.out+tbCards, paysOut=firstCash+bondCash;
      let gPaid=0;for(const c of S.clients)if(c.paid&&c.taken!=null)gPaid+=(+c.due||0)-(+c.taken||0);
      const payIn=S.payouts.reduce((a,x)=>a+(+x.amount||0),0),back=p.paid+payIn+p.feeBack,gain=gPaid+p.tbC;
      let drMe=0,drP=0;for(const w of S.draws){if(w.who==='partners')drP+=+w.amount||0;else drMe+=+w.amount||0}
      const left=S.totalCap-cardsOut-paysOut-mOther+gain-S.stock-drMe-drP;
      const gP=gain*S.share/100,gMe=gain-gP;
      const stk=document.createElement('input');stk.type='number';stk.min='0';stk.step='any';stk.inputMode='decimal';stk.className='num w-money';stk.value=S.stock||'';stk.placeholder='0';stk.setAttribute('aria-label','قيمة البطاقات التي لم تبعها');
      stk.addEventListener('change',()=>run('stock',()=>api('PUT','/api/stock',{stock:+stk.value||0})).then(load));
      rows([
        ['رأس المال المستلم',fmt(S.totalCap),'','total'],
        ['العوائد التي رجعت لحسابي',fmt(back),'good','total'],
        ['سداد عملاء المهلة',fmt(p.paid),'','sub'],
        ['تحويلات تابي وتمارا',fmt(payIn),'','sub'],
        ['المسترد من رسوم السندات',fmt(p.feeBack),'','sub'],
        ['منها ربح',fmt(gain),'good','sub'],
        ['١. عندي بحسابي',fmt(left),left<0?'bad':'good','total'],
        ['منه رأس مال',fmt(left-(gP-drP)-(gMe-drMe)),'','sub'],
        ['منه ربح الشركاء لم يوزَّع ('+S.share+'٪)',fmt(gP-drP),'','sub'],
        ['منه ربحي لم أسحبه ('+(100-S.share)+'٪)',fmt(gMe-drMe),'good','sub'],
        ...(drMe||drP?[['سحبت من ربحي',fmt(drMe),'','sub'],['وزّعت على الشركاء',fmt(drP),'','sub']]:[]),
        ['٢. بطاقات اشتريتها ولم أبعها',stk,'','total'],
        ['٣. بعتها وتنتظر السداد',fmt(cardsOut),'','total'],
        ['بالمهلة (يرجع يوم الراتب)',fmt(p.out),'','sub'],
        ['تابي وتمارا (يرجع يوم الاثنين)',fmt(tbCards),'','sub'],
        ['٤. مصروفات: دفعات وسندات',fmt(paysOut+mOther),'','total'],
        ['الدفعات الأولى (ترجع مع التحويل)',fmt(firstCash),'','sub'],
        ['رسوم السندات (يرجع 35 من كل 75)',fmt(bondCash),'','sub'],
        ...(mOther?[['مصروفات أخرى (لا ترجع)',fmt(mOther),'bad','sub']]:[]),
        ['الأرباح المتوقعة',fmt(p.profit),'good','total'],
        ['للشركاء ('+S.share+'٪)',fmt(ps),'good','sub'],
        ['للتشغيل ('+(100-S.share)+'٪)',fmt(p.profit-ps),'','sub'],
      ]);
      header('عندي بحسابي',left);
      $('sum-pill').textContent=p.n+' عميل مهلة · '+p.tbN+' تابي';
      const late=S.clients.filter(isLate).length;if(late)$('sum-pill').textContent+=' · متأخر '+late;
      kpis([]);renderDraws();
    }else{
      const m=S.me;if(!m){rows([]);return}
      $('title').firstChild.textContent=(m.name||'صفحتي')+' ';$('subtitle').textContent='رأس مالك ونصيبك في مهلة';
      $('sum-title').textContent='كشف حسابك';$('sum-pill').textContent='نسبتك '+m.pct+'٪';
      rows([
        ['رأس مالك',fmt(m.capital)],
        ['نسبتك من مجموع رأس المال',m.pct+'٪','gold'],
        ['المصروف من رأس مالك حاليًا',fmt(m.deployed),'bad'],
        ['المتاح من رأس مالك',fmt(m.capital-m.deployed)],
        ['نصيبك من الربح قبل المصاريف',fmt(m.share_gross)],
        ['ناقص نصيبك من المصاريف',fmt(-m.share_fees),'bad','sub'],
        ['نصيبك من الربح المتوقع (الصافي)',fmt(m.share_expected),'good'],
        ['نصيبك من الربح المحصّل',fmt(m.share_collected),'good','total'],
      ]);
      header('نصيبك من الربح المتوقع',m.share_expected);kpis([]);
    }
  }

  /* ---------- partners ---------- */
  function renderHome(){
    const tb=$('partners');tb.replaceChildren();const p0=pool();
    const exp=c=>Math.round(p0.profit*S.share/100*pctOf(+c||0)*100)/100;
    const col=c=>Math.round(p0.collected*S.share/100*pctOf(+c||0)*100)/100;
    if(!S.partners.length){const tr=document.createElement('tr');const c=td();c.colSpan=8;c.className='empty';c.textContent='لا يوجد شركاء بعد. اضغط «إضافة شريك».';tr.append(c);tb.append(tr)}
    S.partners.forEach((p,k)=>{
      const tr=document.createElement('tr');
      const up=(f,v)=>{p[f]=v;if(f==='capital'){sortPartners();S.totalCap=sumCap()}run('p'+p.id,()=>api('PUT','/api/partner/'+p.id,{[f]:v}));refresh()};
      const idx=td();idx.className='idx';idx.textContent=k+1;
      const cell=(v,cls)=>{const c=td();c.className='num calc'+(cls?' '+cls:'');c.textContent=v;return c};
      const acct=td();const ab=document.createElement('div');ab.className='acct';
      if(p.account){const u=document.createElement('span');u.className='u';u.textContent=p.account;ab.append(u)}
      const mk=document.createElement('button');mk.type='button';mk.className='open';mk.textContent=p.account?'تغيير كلمة المرور':'إنشاء دخول';
      mk.addEventListener('click',()=>openAcct(p));ab.append(mk);
      if(p.account){const rm=document.createElement('button');rm.type='button';rm.className='del';rm.style.fontSize='12px';rm.textContent='إيقاف';
        armed(rm,'إيقاف','تأكيد؟',()=>run('a'+p.id,()=>api('DELETE','/api/partner/'+p.id+'/account')).then(load));ab.append(rm)}
      acct.append(ab);
      const lk=td();const lb=document.createElement('div');lb.className='acct';
      const cp=document.createElement('button');cp.type='button';cp.className='open';cp.textContent=p.link?'نسخ الرابط':'إنشاء رابط';
      cp.addEventListener('click',()=>partnerLink(p,false,'copy'));lb.append(cp);
      if(p.link){
        const wa=document.createElement('button');wa.type='button';wa.className='btn wa';wa.textContent='واتساب';wa.addEventListener('click',()=>partnerLink(p,false,'wa'));lb.append(wa);
        const rn=document.createElement('button');rn.type='button';rn.className='del';rn.style.fontSize='12px';rn.textContent='تجديد';
        armed(rn,'تجديد','يوقف القديم، تأكيد؟',()=>partnerLink(p,true,'copy'));lb.append(rn);
      }
      if(p.notify){const nb=document.createElement('span');nb.className='pill';nb.title='أجهزة فعّلت الإشعارات';nb.textContent='🔔 '+p.notify;lb.append(nb);}
      lk.append(lb);
      const del=document.createElement('button');del.type='button';del.className='del';del.setAttribute('aria-label','حذف الشريك');del.textContent='✕';
      armed(del,'✕','تأكيد حذف الشريك',()=>run('p'+p.id,()=>api('DELETE','/api/partner/'+p.id)).then(load));
      tr.append(idx,td(field('w-name','text',p.name,'اسم الشريك',v=>up('name',v))),td(field('w-money','number',p.capital,'0',v=>up('capital',v))),
        cell(pctTxt(+p.capital||0)),cell(fmt(exp(p.capital)),'pos'),cell(fmt(col(p.capital))),lk,acct,td(del));
      tb.append(tr);
    });
    $('p-cap').textContent=fmt(S.totalCap);$('p-pct').textContent=(S.totalCap?100:0)+'٪';
    $('p-pshare').textContent=fmt(Math.round(p0.profit*S.share)/100);$('p-pcoll').textContent=fmt(Math.round(p0.collected*S.share)/100);
    $('th-share').textContent='نصيبه من الربح المتوقع ('+S.share+'٪)';
  }
  function partnerMsg(name,url){
    return ['السلام عليكم ورحمة الله'+(name?' يا '+name:'')+' 🤍','','حياك الله شريكًا في سعة الشمال 🌟','','هذا رابط صفحتك الخاصة:',url,'',
      'فيها رأس مالك ونسبتك من الصندوق ونصيبك من الربح، وتتحدّث تلقائيًا.','',
      '📱 أضفها لجوالك وفعّل الإشعارات ليصلك تنبيه عند كل عميل جديد، والطريقة مشروحة في الصفحة.','',
      '🔒 الرابط خاص بك، فلا ترسله لأحد.','','نسأل الله البركة لنا ولك.'].join('\n');
  }
  async function partnerLink(p,renew,how){
    try{
      const j=await run('l'+p.id,()=>api('POST','/api/partner/'+p.id+'/link',renew?{renew:true}:{}));
      p.link=j.link;const url=location.origin+'/p/'+j.link;
      if(how==='wa'){window.open('https://wa.me/?text='+encodeURIComponent(partnerMsg(p.name,url)),'_blank','noopener')}
      else{try{await navigator.clipboard.writeText(url);setStatus('نُسخ رابط صفحة '+(p.name||'الشريك'))}catch(e){prompt('انسخ الرابط',url)}}
      refresh();
    }catch(e){}
  }
  $('add-partner').addEventListener('click',()=>run('new',()=>api('POST','/api/partner',{name:''})).then(load));

  /* ---------- clients (الصندوق) ---------- */
  let cRows=new Map();
  function slotCount(){
    const m=Math.max(0,...S.clients.map(c=>c.slot));
    return Math.max(m,1)+extra;
  }
  let pendingSlot=null;
  $('file').addEventListener('change',async e=>{
    const f=e.target.files[0];e.target.value='';if(!f||pendingSlot==null) return;
    const slot=pendingSlot;pendingSlot=null;
    const fd=new FormData();fd.append('file',f);
    setStatus('جارٍ رفع السند…');
    try{const c=await run('c'+slot,()=>api('POST','/api/client/'+slot+'/bond',fd));putClient(c);refresh()}catch(e){}
  });
  function putClient(c){
    const i=S.clients.findIndex(x=>x.slot===c.slot);if(i>=0)S.clients[i]=c;else S.clients.push(c);
  }
  function bondCell(slot,d){
    const wrap=document.createElement('div');wrap.className='bond';
    if(d&&d.bond){
      const src='/bond/'+d.bond;
      if((d.bondType||'').includes('pdf')){const a=document.createElement('a');a.className='pdf';a.href=src;a.target='_blank';a.rel='noopener';a.textContent='PDF';wrap.append(a)}
      else{const img=document.createElement('img');img.src=src;img.alt='صورة السند';img.loading='lazy';img.addEventListener('click',()=>openLight(src));wrap.append(img)}
    }
    const b=document.createElement('button');b.type='button';b.textContent=d&&d.bond?'تغيير':'رفع السند';
    b.addEventListener('click',()=>{pendingSlot=slot;$('file').click()});wrap.append(b);
    return wrap;
  }
  function renderClients(){
    $('rate-chip2').textContent='نسبة الربح '+S.rate+'٪';
    const tb=$('clients');
    const slots=Array.from({length:slotCount()},(_,i)=>i+1);
    const want=new Set(slots);
    for(const [s,r] of cRows) if(!want.has(s)){r.tr.remove();cRows.delete(s)}
    slots.forEach((slot,k)=>{
      const d=clientAt(0,slot)||{};let r=cRows.get(slot);
      if(!r){
        const tr=document.createElement('tr');
        const up=(f,v)=>{
          const c={...(clientAt(0,slot)||{slot}),[f==='bond_no'?'bondNo':f==='due_date'?'dueDate':f]:v};
          if(f==='taken'){c.rate=v==null?null:S.rate;c.due=v==null?null:Math.round(v*(1+S.rate/100)*100)/100}
          if(f==='fee_on'){c.fee=v?40:null;delete c.fee_on}
          putClient(c);updateRow(slot);refresh();
          run('c'+slot,()=>api('PUT','/api/client/'+slot,{[f]:v})).then(x=>{putClient(x);updateRow(slot)}).catch(()=>{});
        };
        r={tr,name:field('w-name','text',d.name,'اسم العميل',v=>up('name',v)),nid:field('w-id','text',d.nid,'رقم الهوية',v=>up('nid',v)),
           bond:field('w-id','text',d.bondNo,'رقم السند',v=>up('bond_no',v)),taken:field('w-money','number',d.taken,'0',v=>up('taken',v)),due:field('w-money auto','number',d.due,'تلقائي',()=>{}),date:field('','date',d.dueDate,'',v=>up('due_date',v||null)),
           profit:document.createElement('td'),phone:field('w-phone','tel',d.phone,'05xxxxxxxx',v=>up('phone',v)),wa:document.createElement('a'),paid:document.createElement('input'),idx:td()};
        r.due.readOnly=true;r.due.tabIndex=-1;r.due.title='يُحسب تلقائيًا من المأخوذ ونسبة الربح';
        r.nid.inputMode='numeric';r.nid.style.direction='ltr';r.nid.style.textAlign='right';
        r.phone.style.direction='ltr';r.phone.style.textAlign='right';r.profit.className='num calc';
        r.wa.className='btn wa';r.wa.target='_blank';r.wa.rel='noopener';r.wa.textContent='واتساب';r.wa.title='فتح محادثة العميل في واتساب';
        r.feeOn=document.createElement('input');r.feeOn.type='checkbox';r.feeOn.setAttribute('aria-label','عليه رسم سند');r.feeOn.title='رسم سند نافذ (75، يرجع 35)';r.feeOn.addEventListener('change',()=>up('fee_on',r.feeOn.checked));
        r.paid.type='checkbox';r.paid.className='paid';r.paid.setAttribute('aria-label','تم السداد');r.paid.addEventListener('change',()=>up('paid',r.paid.checked));
        r.idx.className='idx';
        const ph=document.createElement('div');ph.className='phone';ph.append(r.phone,r.wa);
        const paidTd=td(r.paid);paidTd.className='keep';
        r.bond.style.direction='ltr';r.bond.style.textAlign='right';
        tr.append(r.idx,td(r.name),td(ph),td(r.taken),td(r.due),td(r.date),td(r.feeOn),paidTd);
        cRows.set(slot,r);
      }
      if(tb.children[k]!==r.tr) tb.insertBefore(r.tr,tb.children[k]||null);
      r.idx.textContent=slot;
      setVal(r.name,d.name);setVal(r.nid,d.nid);setVal(r.taken,d.taken);setVal(r.due,d.due);setVal(r.phone,d.phone);r.paid.checked=!!d.paid;r.feeOn.checked=d.fee!=null;
      setVal(r.bond,d.bondNo);setVal(r.date,d.dueDate);
      updateRow(slot);
    });
    let taken=0,due=0,paid=0,prof=0;for(const c of S.clients){taken+=+c.taken||0;due+=+c.due||0;if(c.taken!=null)prof+=(+c.due||0)-(+c.taken||0)-(+c.fee||0);if(c.paid)paid+=+c.due||0}
    $('c-taken').textContent=fmt(taken);$('c-due').textContent=fmt(due);$('c-paid').textContent=fmt(paid);$('c-fees').textContent=S.clients.filter(c=>c.fee!=null).length+' سند';
    const miss=S.clients.filter(c=>c.name&&c.taken==null&&!c.paid).map(c=>c.name),late=S.clients.filter(isLate).length;
    $('clients-note').textContent=(miss.length?'⚠️ ناقص المبلغ المأخوذ ('+miss.length+'): '+miss.join('، ')+'. ':'')+(late?'🔴 متأخر عن السداد: '+late+'. ':'')+'التعديل يُحفظ تلقائيًا.';
  }
  function updateRow(slot){
    const r=cRows.get(slot);if(!r) return;const d=clientAt(0,slot)||{};
    const has=d.taken!=null&&d.due!=null;const p=(+d.due||0)-(+d.taken||0)-(+d.fee||0);
    setVal(r.due,d.due);
    r.profit.textContent=has?fmt(p):'';r.profit.classList.toggle('pos',has&&p>0);r.profit.classList.toggle('neg',has&&p<0);
    const link=waLink(d.phone);
    if(link){r.wa.href=link;r.wa.removeAttribute('aria-disabled')}else{r.wa.removeAttribute('href');r.wa.setAttribute('aria-disabled','true')}
    r.tr.classList.toggle('is-paid',!!d.paid);r.tr.classList.toggle('late',!!isLate(d));
  }
  $('add-client').addEventListener('click',()=>{tab='new';$('n-done').hidden=true;refresh();setTimeout(()=>$('n-name').focus(),0)});

  /* ---------- rate & share ---------- */
  function drawPresets(box,active,onPick,extraV){
    const vals=PRESETS.concat(extraV!=null&&!PRESETS.includes(extraV)?[extraV]:[]);
    box.replaceChildren(...vals.map(v=>{const b=document.createElement('button');b.type='button';b.textContent=v+'٪';
      b.setAttribute('aria-pressed',String(+active===v));b.addEventListener('click',()=>onPick(v));return b}));
  }
  function setRate(v){S.rate=v;run('rate',()=>api('PUT','/api/rate',{rate:v}));refresh()}
  $('rate-input').addEventListener('change',()=>{const v=$('rate-input').value;if(v===''||!(+v>=0)){setVal($('rate-input'),S.rate);return}setRate(+v)});
  armed($('apply-rate'),'تعميم النسبة','تأكيد إعادة الحساب',()=>{
    run('apply',()=>api('POST','/api/rate/apply',{})).then(j=>{setStatus('تم تعميم '+j.rate+'٪ على '+j.changed+' عميل');load()}).catch(()=>{});
  });
  $('share-input').addEventListener('change',()=>{
    const v=$('share-input').value;if(v===''||!(+v>=0&&+v<=100)){setVal($('share-input'),S.share);return}
    S.share=+v;run('share',()=>api('PUT','/api/share',{share:+v}));refresh();
  });

  /* ---------- new client ---------- */
  const BOND_COST=40;   // رسم السند 75 من الصندوق، يعود منه 35 مع السداد
  function newCalc(){
    const t=$('n-taken').value===''?null:+$('n-taken').value;
    const d=t==null?0:Math.round(t*(1+S.rate/100)*100)/100;
    $('n-due').textContent=fmt(d);$('n-profit').textContent=fmt(t==null?0:d-t-BOND_COST);$('n-rate').textContent='نسبة الربح '+S.rate+'٪';
  }
  $('n-taken').addEventListener('input',newCalc);
  $('new-form').addEventListener('submit',async e=>{
    e.preventDefault();$('n-err').textContent='';
    const name=$('n-name').value.trim();
    if(!name){$('n-err').textContent='اكتب اسم العميل';$('n-name').focus();return}
    const t=$('n-taken').value===''?null:+$('n-taken').value;
    const btn=$('n-save');btn.disabled=true;
    try{
      const c=await run('new',()=>api('POST','/api/client',{name,nid:$('n-nid').value,phone:$('n-phone').value,bond_no:$('n-bond').value,due_date:$('n-date').value||null,taken:t}));
      $('n-done-txt').textContent='أُضيف «'+name+'» إلى العملاء'+(t!=null?' بمبلغ '+fmt(t)+'، والمطلوب '+fmt(c.due)+' ريال':'')+'.';
      $('n-done').hidden=false;
      for(const id of ['n-name','n-nid','n-phone','n-taken','n-bond','n-date']) $(id).value='';newCalc();
      await load();
    }catch(err){$('n-err').textContent=err.message}
    btn.disabled=false;
  });

  /* ---------- pay ---------- */
  function renderPay(){
    const list=$('pay-list');let due=0,paid=0,cnt=0,done=0;
    const rs=S.clients.filter(c=>+c.due).sort((a,b)=>(!!a.paid)-(!!b.paid)||(a.dueDate||'9').localeCompare(b.dueDate||'9')||a.slot-b.slot);let late=0;
    list.replaceChildren();
    for(const c of rs){
      cnt++;due+=+c.due;if(c.paid){done++;paid+=+c.due}
      const el=document.createElement('div');el.className='pitem';
      const n=document.createElement('span');n.className='n';n.textContent=c.name||'عميل';
      if(c.dueDate){const dt=document.createElement('span');dt.className='dt';dt.textContent=' · '+dateTxt(c.dueDate);n.append(dt)}
      const side=document.createElement('span');side.className='side';
      const v=document.createElement('span');const vn=document.createElement('span');vn.className='num';vn.textContent=fmt(c.due);v.append(vn,' ريال');side.append(v);
      const lt=isLate(c);if(lt)late++;
      const pl=document.createElement('span');pl.className='pill'+(c.paid?' ok':lt?' late':'');pl.textContent=c.paid?'مسدَّد':lt?'متأخر':'متبقٍّ';side.append(pl);
      const wl=c.paid?'':waLink(c.phone);if(wl){const a=document.createElement('a');a.className='btn wa';a.href=wl;a.target='_blank';a.rel='noopener';a.textContent='واتساب';side.append(a)}
      el.append(n,side);list.append(el);
    }
    if(!rs.length) list.append(Object.assign(document.createElement('p'),{className:'empty',textContent:'لا توجد مبالغ مطلوبة بعد.'}));
    $('pay-bar').style.width=(due?Math.round(paid/due*100):0)+'%';
    $('pay-txt').textContent='سدّد '+done+' من '+cnt+(late?' · متأخر '+late:'');$('pay-left').textContent='المتبقي '+fmt(due-paid)+' ريال';
    $('pay-pill').textContent=fmt(paid)+' من '+fmt(due);
  }

  /* ---------- المصاريف ---------- */
  const EXK={first:'دفعة أولى',bond:'رسم سند',other:'مصروف آخر'};
  function renderExp(){
    const p=pool();
    $('ex-pill').textContent=S.expenses.length+' مصروف';
    $('ex-sum').replaceChildren(...[['مدفوع',p.exAmt,''],['رجع',p.exDone,'good'],['ينتظر الرجوع',p.exWait,'gold'],['صافي لا يرجع',p.exNet,'bad'],['رسوم السندات (تلقائي من العملاء)',p.bondFees,'bad']]
      .map(([l,v,c])=>{const d=document.createElement('div');d.className='kpi';const a=document.createElement('span');a.textContent=l;const b=document.createElement('b');b.className='num '+c;b.textContent=fmt(v);d.append(a,b);return d}));
    const tb=$('ex-list');tb.replaceChildren();
    if(!S.expenses.length){const tr=document.createElement('tr');const c=td();c.colSpan=7;c.className='empty';c.textContent='لا توجد مصاريف بعد.';tr.append(c);tb.append(tr)}
    for(const e of S.expenses){
      const tr=document.createElement('tr');
      const up=(f,v)=>{e[f]=v;run('e'+e.id,()=>api('PUT','/api/expense/'+e.id,{[f]:v}));refresh()};
      const k=td();k.textContent=EXK[e.kind]||e.kind;
      const dt=td();dt.className='num';dt.textContent=dateTxt(e.at);
      const net=td();net.className='num calc';net.textContent=fmt((+e.amount||0)-(+e.back||0));
      const rb=document.createElement('input');rb.type='checkbox';rb.checked=!!e.returned;rb.disabled=!(+e.back);rb.setAttribute('aria-label','رجع المبلغ');rb.addEventListener('change',()=>up('returned',rb.checked));
      const del=document.createElement('button');del.type='button';del.className='del';del.textContent='✕';del.setAttribute('aria-label','حذف المصروف');
      armed(del,'✕','تأكيد الحذف',()=>run('e'+e.id,()=>api('DELETE','/api/expense/'+e.id)).then(load));
      tr.append(dt,k,td(field('w-name','text',e.note,'البيان',v=>up('note',v))),td(field('w-money','number',e.amount,'0',v=>up('amount',v||0))),
        td(field('w-money','number',e.back,'0',v=>up('back',v||0))),net,td(rb),td(del));
      tb.append(tr);
    }
  }
  $('ex-kind').addEventListener('change',()=>{const k=$('ex-kind').value;if(k==='first')$('ex-back').value=$('ex-amount').value;else if(k==='bond'){$('ex-amount').value=75;$('ex-back').value=35}else{$('ex-back').value=0}});
  $('ex-amount').addEventListener('input',()=>{if($('ex-kind').value==='first')$('ex-back').value=$('ex-amount').value});
  $('ex-form').addEventListener('submit',ev=>{ev.preventDefault();
    const amount=+$('ex-amount').value||0;if(!amount){$('ex-err').textContent='اكتب مبلغ المصروف';return}
    $('ex-err').textContent='';
    run('exnew',()=>api('POST','/api/expense',{kind:$('ex-kind').value,amount,back:+$('ex-back').value||0,note:$('ex-note').value.trim(),at:$('ex-date').value||today()}))
      .then(()=>{$('ex-amount').value='';$('ex-back').value='';$('ex-note').value='';load()},e=>{$('ex-err').textContent=e.message});
  });

  /* ---------- تابي ---------- */
  const T_PCT=0.0699,T_FIX=1.5,T_VAT=0.15,T_MARGIN=0.30;
  const tFee=l=>l?Math.round((l*T_PCT+T_FIX)*(1+T_VAT)*100)/100:0;
  function tLink(cards,m){if(!cards)return 0;const P=(cards*(1+T_MARGIN)+T_FIX*(1+T_VAT))/(1-T_PCT*(1+T_VAT)-1/m);return Math.ceil((P+1)/10)*10-1}
  function tPayday(at){const d=new Date(at+'T00:00:00Z');if(isNaN(d))return '';const w=(d.getUTCDay()+6)%7;d.setUTCDate(d.getUTCDate()+7-w);return d.toISOString().slice(0,10)}
  let tAuto=true,fAuto=true;
  function tCalc(){
    const cards=+$('tb-cards').value||0,m=+$('tb-months').value||4;
    if(tAuto)$('tb-link').value=cards?tLink(cards,m):'';
    const link=+$('tb-link').value||0;
    if(fAuto)$('tb-first').value=link?Math.round(link/m*100)/100:'';
    const first=+$('tb-first').value||0,fee=tFee(link),payout=link-fee,prof=payout-cards-first;
    $('tb-prev').replaceChildren(...[['تدفع مقدّمًا',cards+first],['عمولة تابي مع الضريبة',fee],['يحوّله تابي',payout],['ربح العملية',prof],['نسبة الربح من البطاقات',cards?Math.round(prof/cards*1000)/10+'٪':'—']]
      .map(([l,v])=>{const s=document.createElement('span');s.append(l+' ');const b=document.createElement('b');b.className='num';b.textContent=typeof v==='number'?fmt(v):v;s.append(b);return s}));
  }
  ['tb-cards','tb-months'].forEach(id=>{$(id).addEventListener('input',tCalc);$(id).addEventListener('change',tCalc)});tCalc();
  $('tb-link').addEventListener('input',()=>{tAuto=!$('tb-link').value;tCalc()});
  $('tb-first').addEventListener('input',()=>{fAuto=!$('tb-first').value;tCalc()});
  $('tb-form').addEventListener('submit',ev=>{ev.preventDefault();
    const d={provider:$('tb-prov').value,note:$('tb-note').value.trim(),at:$('tb-date').value||today(),cards:+$('tb-cards').value||0,months:+$('tb-months').value||4,link:+$('tb-link').value||0,first:+$('tb-first').value||0};
    if(!d.cards||!d.link){$('tb-err').textContent='اكتب قيمة البطاقات ومبلغ رابط الدفع';return}
    $('tb-err').textContent='';
    run('tbnew',()=>api('POST','/api/tabby',d)).then(()=>{['tb-note','tb-cards','tb-link','tb-first'].forEach(i=>$(i).value='');tAuto=fAuto=true;tCalc();load()},e=>{$('tb-err').textContent=e.message});
  });
  function renderTabby(){
    const T=S.tabby,P=S.payouts,sum=(l,f)=>l.reduce((a,x)=>a+(+f(x)||0),0);
    const cards=sum(T,t=>t.cards),first=sum(T,t=>t.first),paid=cards+first,exp=sum(T,t=>t.payout);
    const recv=sum(P,x=>x.amount),wait=sum(T.filter(t=>!t.received),t=>t.payout),prof=sum(T,t=>t.profit);
    $('tb-pill').textContent=T.length+' عملية';
    const line=(l,v,cls,sub)=>{const d=document.createElement('div');d.className='tl'+(cls?' '+cls:'');const a=document.createElement('span');a.textContent=l;if(sub){const s=document.createElement('small');s.textContent=sub;a.append(s)}const b=document.createElement('b');b.className='num';b.textContent=fmt(v);d.append(a,b);return d};
    $('tb-stmt').replaceChildren(
      line('مصاريف البطاقات',cards,'out'),line('الدفعات الأولى',first,'out'),line('إجمالي المدفوع',paid,'sub'),
      line('العوائد المتوقعة',exp,'',  'الرابط ناقص عمولة تابي وضريبتها'),
      line('وصل منها',recv,'in',P.length?'حسب ما سجّلته من التحويلات':''),line('ينتظر التحويل',wait,'wait'),
      line('ربح تابي',prof,'total','العوائد المتوقعة − إجمالي المدفوع'));
    /* الاثنين */
    const days={};for(const t of T){const d=t.payday||'';(days[d]=days[d]||[]).push(t)}
    for(const p of P)days[p.at]=days[p.at]||[];
    const keys=Object.keys(days).filter(Boolean).sort().reverse(),box=$('tb-pays');box.replaceChildren();
    if(!keys.length){const p=document.createElement('p');p.className='empty';p.textContent='لا عوائد بعد.';box.append(p)}
    const td0=today();
    for(const k of keys){
      const l=days[k],e=sum(l,t=>t.payout),pay=P.find(x=>x.at===k);
      const row=document.createElement('div');row.className='pd'+(pay?' done':(k<td0?' late':''));
      const h=document.createElement('div');h.className='pdh';
      const t1=document.createElement('b');t1.textContent='الاثنين '+dateTxt(k);
      const t2=document.createElement('small');t2.textContent=l.length+' عملية · المتوقع '+fmt(e);
      h.append(t1,t2);row.append(h);
      if(pay){
        const r=document.createElement('div');r.className='pdv';
        const v=document.createElement('b');v.className='num good';v.textContent=fmt(pay.amount);
        const df=Math.round((pay.amount-e)*100)/100,dd=document.createElement('small');
        dd.textContent=Math.abs(df)<0.01?'مطابق للمتوقع':('الفرق '+(df>0?'+':'')+fmt(df));
        const und=document.createElement('button');und.type='button';und.className='del';und.textContent='✕';und.setAttribute('aria-label','إلغاء تسجيل العائد');
        armed(und,'✕','إلغاء',()=>run('pay'+pay.id,()=>api('DELETE','/api/tabby/payout/'+pay.id)).then(load));
        r.append(v,dd,und);row.append(r);
        if(pay.note){const n=document.createElement('p');n.className='pdn';n.textContent=pay.note;row.append(n)}
      }else{
        const f=document.createElement('form');f.className='pdf';
        const inp=document.createElement('input');inp.type='number';inp.step='any';inp.inputMode='decimal';inp.className='num';inp.placeholder=fmt(e);inp.setAttribute('aria-label','المبلغ الذي وصل');
        const nt=document.createElement('input');nt.type='text';nt.placeholder='ملاحظة (اختياري)';nt.setAttribute('aria-label','ملاحظة');
        const bt=document.createElement('button');bt.className='primary';bt.type='submit';bt.textContent='وصل';
        f.append(inp,nt,bt);
        f.addEventListener('submit',ev=>{ev.preventDefault();const amt=+inp.value||Math.round(e*100)/100;if(!amt)return;
          run('pay'+k,()=>api('POST','/api/tabby/payout',{at:k,amount:amt,note:nt.value.trim()})).then(load)});
        row.append(f);
      }
      box.append(row);
    }
    /* العمليات */
    const tb=$('tb-list');tb.replaceChildren();
    if(!T.length){const tr=document.createElement('tr');const c=td();c.colSpan=9;c.className='empty';c.textContent='لا توجد عمليات بعد.';tr.append(c);tb.append(tr)}
    for(const t of T){
      const tr=document.createElement('tr');
      const up=(f,v)=>run('t'+t.id,()=>api('PUT','/api/tabby/'+t.id,{[f]:v})).then(load);
      const cell=(v,cls)=>{const c=td();c.className='num calc'+(cls?' '+cls:'');c.textContent=v;return c};
      const dt=td();dt.className='num';dt.textContent=dateTxt(t.at);
      const pd=td();pd.className='num';pd.textContent=(t.received?'✓ ':'')+dateTxt(t.payday);if(t.received)pd.classList.add('pos');
      const del=document.createElement('button');del.type='button';del.className='del';del.textContent='✕';del.setAttribute('aria-label','حذف العملية');
      armed(del,'✕','تأكيد الحذف',()=>run('t'+t.id,()=>api('DELETE','/api/tabby/'+t.id)).then(load));
      const pv=document.createElement('select');pv.setAttribute('aria-label','الجهة');
      for(const [v,l] of [['tabby','تابي'],['tamara','تمارا']]){const o=document.createElement('option');o.value=v;o.textContent=l;if((t.provider||'tabby')===v)o.selected=true;pv.append(o)}
      pv.addEventListener('change',()=>up('provider',pv.value));
      tr.append(dt,td(pv),td(field('w-name','text',t.note,'العميل',v=>up('note',v))),td(field('w-money','number',t.cards,'0',v=>up('cards',v||0))),
        td(field('w-money','number',t.first,'0',v=>up('first',v||0))),td(field('w-money','number',t.link,'0',v=>up('link',v||0))),
        cell(fmt(t.profit),'pos'),pd,td(del));
      tb.append(tr);
    }
  }


  /* ---------- tabs ---------- */
  function tabsFor(){
    if(ADMIN) return [['summary','الملخص'],['clients','العملاء'],['tabby','تابي وتمارا'],['partners','الشركاء'],['settings','الإعدادات']];
    return [['summary','الملخص']];
  }
  function applyTabs(){
    const list=tabsFor();if(!list.some(t=>t[0]===tab)&&!(ADMIN&&tab==='new')) tab='summary';
    const box=$('tabs');const key=list.map(t=>t[0]).join();
    if(box.dataset.k!==key){box.dataset.k=key;box.replaceChildren(...list.map(([k,l])=>{const b=document.createElement('button');b.type='button';b.className='tab';b.setAttribute('role','tab');b.dataset.tab=k;b.textContent=l;b.addEventListener('click',()=>{tab=k;if(k==='new')$('n-done').hidden=true;refresh()});return b}))}
    for(const b of box.children) b.setAttribute('aria-selected',String(b.dataset.tab===tab));
    $('v-summary').hidden=tab!=='summary';$('v-home').hidden=tab!=='partners';$('v-partner').hidden=tab!=='clients';$('v-pay').hidden=true;$('v-new').hidden=tab!=='new';$('v-exp').hidden=tab!=='settings';$('v-tabby').hidden=tab!=='tabby';$('v-settings').hidden=tab!=='settings';
  }
  function refresh(){
    applyTabs();renderSummary();
    $('rate-card').hidden=!ADMIN;$('share-card').hidden=!ADMIN;$('import-card').hidden=!(ADMIN&&!S.partners.length);
    if(ADMIN){
      renderHome();if(tab==='clients')renderClients();renderPay();renderExp();renderTabby();newCalc();
      setVal($('share-input'),S.share);$('share-chip').textContent='الشركاء '+S.share+'٪ · التشغيل '+(100-S.share)+'٪';$('share-ops').textContent='والتشغيل '+(100-S.share)+'٪';
      setVal($('rate-input'),S.rate);$('rate-chip').textContent='الحالية '+S.rate+'٪';drawPresets($('presets'),S.rate,setRate,null);
    }
    calcRate();
  }

  /* ---------- partner account modal ---------- */
  let acctP=null;
  function openAcct(p){
    acctP=p;$('acct-h').textContent='دخول '+(p.name||'الشريك');$('acct-user').value=p.account||'';$('acct-pass').value='';$('acct-err').textContent='';
    $('acct-form').hidden=false;$('acct-done').hidden=true;$('acct-modal').hidden=false;$('acct-user').focus();
  }
  $('acct-cancel').addEventListener('click',()=>{$('acct-modal').hidden=true});
  $('acct-close').addEventListener('click',()=>{$('acct-modal').hidden=true;load()});
  $('acct-save').addEventListener('click',async()=>{
    $('acct-err').textContent='';
    try{
      const j=await api('POST','/api/partner/'+acctP.id+'/account',{username:$('acct-user').value,password:$('acct-pass').value});
      const c=$('acct-cred');c.replaceChildren();
      const line=(k,v)=>{const d=document.createElement('div');d.append(k+': ');const b=document.createElement('b');b.textContent=v;d.append(b);c.append(d)};
      line('الرابط',location.origin);line('اسم المستخدم',j.username);line('كلمة المرور',j.password);
      $('acct-form').hidden=true;$('acct-done').hidden=false;
    }catch(e){$('acct-err').textContent=e.message}
  });
  $('acct-copy').addEventListener('click',()=>{
    const t=$('acct-cred').innerText;
    try{navigator.clipboard.writeText(t).then(()=>setStatus('تم النسخ'),()=>{})}catch(e){}
  });

  /* ---------- own password ---------- */
  $('pw-open').addEventListener('click',()=>{$('pw-old').value='';$('pw-new').value='';$('pw-err').textContent='';$('pw-modal').hidden=false;$('pw-old').focus()});
  $('pw-cancel').addEventListener('click',()=>{$('pw-modal').hidden=true});
  $('pw-save').addEventListener('click',async()=>{
    try{await api('POST','/api/password',{old:$('pw-old').value,new:$('pw-new').value});$('pw-modal').hidden=true;setStatus('تم تغيير كلمة المرور')}
    catch(e){$('pw-err').textContent=e.message}
  });

  /* ---------- import ---------- */
  $('import-btn').addEventListener('click',async()=>{
    const t=$('import-text').value.trim();if(!t) return;
    try{const j=await api('POST','/api/import',{data:t});setStatus('تم استيراد '+j.partners+' شريك');$('import-text').value='';load()}
    catch(e){setStatus(e.message,true)}
  });

  /* ---------- lightbox ---------- */
  function openLight(src){
    const box=document.createElement('div');box.className='light';box.setAttribute('role','dialog');box.setAttribute('aria-label','صورة السند');
    const img=document.createElement('img');img.src=src;img.alt='صورة السند';
    const b=document.createElement('button');b.type='button';b.textContent='إغلاق';
    const close=()=>{box.remove();document.removeEventListener('keydown',esc)};const esc=e=>{if(e.key==='Escape')close()};
    b.addEventListener('click',close);box.addEventListener('click',e=>{if(e.target===box)close()});
    document.addEventListener('keydown',esc);box.append(img,b);document.body.append(box);b.focus();
  }

  /* ---------- calculator ---------- */
  let qRate=null;
  function calcRate(){
    if(qRate==null) qRate=S.rate;
    drawPresets($('q-presets'),qRate,v=>{qRate=v;calcRate()},qRate);qcalc();
  }
  function qcalc(){
    const a=+$('q-amount').value||0;const rr=+qRate||0;const p=Math.round(a*rr)/100;
    $('q-profit').textContent=fmt(p)+' ('+rr+'٪)';$('q-total').textContent=fmt(a+p);
  }
  $('q-amount').addEventListener('input',qcalc);
  const KEYS=[['C','fn'],['⌫','fn'],['%','op'],['÷','op'],['7'],['8'],['9'],['×','op'],['4'],['5'],['6'],['−','op'],['1'],['2'],['3'],['+','op'],['0','wide'],['.'],['=','eq']];
  let expr='';
  function evalExpr(e){
    const t=e.replace(/×/g,'*').replace(/÷/g,'/').replace(/−/g,'-');
    const toks=t.match(/\d*\.?\d+%?|[-+*/]/g)||[];const vals=[],ops=[];const prec={'+':1,'-':1,'*':2,'/':2};
    const ap=()=>{const o=ops.pop(),b=vals.pop(),a=vals.pop();if(a==null||b==null) throw 0;vals.push(o==='+'?a+b:o==='-'?a-b:o==='*'?a*b:(b===0?NaN:a/b))};
    let expectNum=true,neg=false;
    for(const k of toks){
      if(k.length===1&&'+-*/'.includes(k)){if(expectNum&&k==='-'){neg=!neg;continue}if(expectNum) throw 0;while(ops.length&&prec[ops[ops.length-1]]>=prec[k]) ap();ops.push(k);expectNum=true}
      else{let v=parseFloat(k);if(k.endsWith('%'))v=v/100;if(neg){v=-v;neg=false}vals.push(v);expectNum=false}
    }
    while(ops.length) ap();if(vals.length!==1||!isFinite(vals[0])) throw 0;return Math.round(vals[0]*1e10)/1e10;
  }
  function show(){$('c-ex').textContent='';$('c-out').textContent=expr||'0'}
  function press(k){
    if(k==='C'){expr='';return show()}
    if(k==='⌫'){expr=expr.slice(0,-1);return show()}
    if(k==='='){try{const v=evalExpr(expr);$('c-ex').textContent=expr+' =';expr=String(v);$('c-out').textContent=v.toLocaleString('en-US',{maximumFractionDigits:10})}catch(e){$('c-out').textContent='خطأ'}return}
    if('÷×−+'.includes(k)&&expr&&'÷×−+'.includes(expr.slice(-1))) expr=expr.slice(0,-1);
    if(k==='%'&&!/\d$/.test(expr)) return;
    expr+=k;show();
  }
  for(const [k,c] of KEYS){const b=document.createElement('button');b.type='button';b.textContent=k;if(c)b.className=c;b.setAttribute('aria-label',k);b.addEventListener('click',()=>press(k));$('keys').append(b)}
  const calcEl=$('calc'),fab=$('calc-open');
  function toggleCalc(open){calcEl.hidden=!open;fab.setAttribute('aria-expanded',String(open));if(open){calcRate();$('q-amount').focus()}}
  fab.addEventListener('click',()=>toggleCalc(calcEl.hidden));
  $('calc-close').addEventListener('click',()=>{toggleCalc(false);fab.focus()});
  document.addEventListener('keydown',e=>{
    if(calcEl.hidden||e.target.tagName==='INPUT'||e.target.tagName==='TEXTAREA') return;
    const map={'*':'×','/':'÷','-':'−','+':'+','Enter':'=','=':'=','Backspace':'⌫','Escape':'C','%':'%','.':'.'};
    if(/^\d$/.test(e.key)){press(e.key);e.preventDefault()}else if(map[e.key]){press(map[e.key]);e.preventDefault()}
  });

  /* ---------- start + refresh ---------- */
  load();
  setInterval(()=>{
    if(document.hidden) return;
    const a=document.activeElement;if(a&&(a.tagName==='INPUT'||a.tagName==='TEXTAREA')) return;
    if(!$('acct-modal').hidden||!$('pw-modal').hidden) return;
    load();
  },30000);
})();

/* حاسبة رابط الدفع */
(function(){
  const g=id=>document.getElementById(id);if(!g('lc-form'))return;
  const keys=['lc-prov','lc-fee','lc-cards','lc-profit','lc-who','lc-months'];
  try{const s=JSON.parse(localStorage.getItem('lcalc')||'{}');keys.forEach(k=>{if(s[k]!=null&&s[k]!=='')g(k).value=s[k]})}catch(e){}
  const n=v=>Number(v).toLocaleString('en-US',{maximumFractionDigits:0});
  function calc(){
    const prov=g('lc-prov').value;
    const who=g('lc-who').value,m=+g('lc-months').value,C=+g('lc-cards').value||0,p=+g('lc-profit').value||0,r=(+g('lc-fee').value||0)/100;
    g('lc-mw').style.display=who==='us'?'':'none';
    try{const s={};keys.forEach(k=>s[k]=g(k).value);localStorage.setItem('lcalc',JSON.stringify(s))}catch(e){}
    const d=who==='us'?1/m:0,den=1-r*1.15-d;
    if(C<=0||den<=0){g('lc-link').textContent='—';g('lc-det').textContent='';g('lc-msg').value='';return}
    let L=(C*(1+p/100)+1.725)/den;L=Math.ceil((L+1)/10)*10-1;
    const fee=(r*L+1.5)*1.15,first=L*d,prof=L-fee-first-C;
    g('lc-link').textContent=n(L);
    const t=msg(L,first,m,who,C,prov);g('lc-msg').value=t;g('lc-wa').href='https://wa.me/?text='+encodeURIComponent(t);
    g('lc-det').innerHTML='<span>ربحك <b>'+n(prof)+'</b> ('+Math.round(prof/C*100)+'٪)</span><span>العمولة <b>'+n(fee)+'</b></span><span>الدفعة الأولى <b>'+(who==='us'?n(first)+' علينا':'على العميل')+'</b></span><span>القسط ≈ <b>'+n(L/(who==='us'?m:4))+'</b></span>';
  }
  function msg(L,first,m,who,C,prov){
    const name=prov==='tamara'?'تمارا':'تابي',approx=who==='us'&&m>=6?' تقريبًا':'';
    const cnt=(k,pl,sg)=>k+' '+(k>=3&&k<=10?pl:sg);
    const lines=['حيّاك الله 🌿','تاخذ بطاقات سوا بقيمة '+n(C)+' ريال'];
    if(who==='us'){const q=L/m,tot=q*(m-1);
      lines.push('وتسدد '+n(tot)+' ريال فقط'+approx,'('+cnt(m-1,'أقساط','قسطًا')+' شهرية، كل قسط '+n(q)+' ريال)','والقسط الأول علينا، ما تدفع شي الحين.','',
        'الطريقة: نرسل لك رابط '+name+' بمبلغ '+n(L)+' ريال، واختر فيه '+cnt(m,'أشهر','شهرًا')+'.');}
    else lines.push('وتسدد '+n(L)+' ريال على أقساط '+name+' حسب عدد الأشهر اللي تختاره.','','الطريقة: نرسل لك رابط '+name+' بمبلغ '+n(L)+' ريال.');
    lines.push('البطاقات تكون ملكك فور إتمام الدفع، تقدر تجي تستلمها، وتستخدمها أو تبيعها بالسوق كما تشاء.','🔒 لا تشارك رمز التحقق مع أي أحد، حتى معنا.');
    return lines.join('\n');
  }
  g('lc-copy').addEventListener('click',()=>{const t=g('lc-msg').value;if(!t)return;
    const done=()=>{g('lc-copy').textContent='تم النسخ ✓';setTimeout(()=>g('lc-copy').textContent='نسخ الرسالة',1800)};
    (navigator.clipboard?navigator.clipboard.writeText(t):Promise.reject()).then(done,()=>{g('lc-msg').select();document.execCommand('copy');done()})});
  g('lc-prov').addEventListener('change',()=>{const v=g('lc-prov').value;g('lc-fee').value='6.99';calc()});
  keys.forEach(k=>g(k).addEventListener('input',calc));
  g('lc-form').addEventListener('submit',e=>e.preventDefault());
  calc();
})();
