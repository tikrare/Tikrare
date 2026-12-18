// Tikrare Köprü: TikTok yayınına BU bilgisayardan bağlanır, olayları siteye iletir.
// Pencere: tarayıcıda açılan yerel sayfa (http://127.0.0.1:47831). Kullanıcı sitedeki hesabıyla giriş yapar.
const fs = require('fs');
const path = require('path');
const http = require('http');
const { exec } = require('child_process');

const KLASOR = process.pkg ? path.dirname(process.execPath) : __dirname;
const AYAR = path.join(KLASOR, 'ayar.json');
const SITE = process.env.TIKRARE_SITE || 'https://tikrare-1.onrender.com';
const PORT = 47831;

function hataGoster(e) {
  const m = 'HATA: ' + (e && e.stack ? e.stack : e);
  console.log(m);
  try { fs.writeFileSync(path.join(KLASOR, 'hata.txt'), m); } catch (x) {}
  console.log('\nBu yazıyı (veya hata.txt dosyasını) Claude\'a gönder. Pencere 10 dakika açık kalır.');
  setTimeout(() => process.exit(1), 600000);
}
process.on('uncaughtException', hataGoster);
process.on('unhandledRejection', hataGoster);
console.log('Tikrare köprü başlıyor...');

let Baglanti;
try {
  const lib = require('tiktok-live-connector');
  Baglanti = lib.TikTokLiveConnection || lib.WebcastPushConnection;
  if (!Baglanti) throw new Error('TikTok kütüphanesi yüklenemedi: ' + Object.keys(lib).join(','));
} catch (e) { hataGoster(e); }

const guvenli = (k, v) => (typeof v === 'bigint' ? v.toString() : v);
const tarayiciAc = () => { if (process.platform === 'win32') exec('start "" "http://127.0.0.1:' + PORT + '"'); };

// ---------- Ayar ----------
let ayar = {};
try { ayar = JSON.parse(fs.readFileSync(AYAR, 'utf8')); } catch (e) {}
function ayarKaydet() { try { fs.writeFileSync(AYAR, JSON.stringify(ayar, null, 2)); } catch (e) {} }
function tokenBul(metin) { const m = String(metin).match(/[0-9a-f]{32}/i); return m ? m[0].toLowerCase() : ''; }
if (ayar.token) ayar.token = tokenBul(ayar.token);

// ---------- Durum ----------
const durum = {
  baglanti: 'kapali',      // kapali | bekliyor | bagli
  mesaj: '',
  sayac: { gift: 0, like: 0, chat: 0, member: 0 },
  site: '',                // siteye ulaşma durumu
  bilgi: null              // { kullanici, abonelik, linkler }
};
let kuyruk = [];
let canli = null;
let tekrarZaman = null;

async function siteyeSor(yol, govde) {
  const r = await fetch(SITE + yol, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(govde) });
  let j = {};
  try { j = await r.json(); } catch (e) {}
  return { durum: r.status, veri: j };
}

async function bilgiYenile() {
  if (!ayar.token) return;
  try {
    const r = await siteyeSor('/api/kopru-bilgi', { token: ayar.token });
    if (r.durum === 200) { durum.bilgi = r.veri; durum.site = 'tamam'; }
    else if (r.durum === 403) { oturumKapat(); }
  } catch (e) { durum.site = 'Siteye ulaşılamıyor'; }
}

// ---------- TikTok bağlantısı ----------
function baglantiDurdur() {
  if (tekrarZaman) { clearTimeout(tekrarZaman); tekrarZaman = null; }
  if (canli) { try { canli.removeAllListeners(); canli.disconnect(); } catch (e) {} canli = null; }
  durum.baglanti = 'kapali';
}
function baglantiBaslat() {
  baglantiDurdur();
  if (!ayar.token || !ayar.kullanici || !Baglanti) return;
  durum.baglanti = 'bekliyor';
  durum.mesaj = 'TikTok’a bağlanılıyor: @' + ayar.kullanici;
  console.log(durum.mesaj);
  const c = new Baglanti(ayar.kullanici, { processInitialData: false, fetchRoomInfoOnConnect: true });
  canli = c;
  ['gift', 'like', 'member', 'chat', 'streamEnd'].forEach((olay) => {
    c.on(olay, (veri) => {
      if (durum.sayac[olay] !== undefined) durum.sayac[olay]++;
      kuyruk.push({ olay, veri }); if (kuyruk.length > 2000) kuyruk.shift();
    });
  });
  c.on('error', (e) => console.log('Olay hatası:', e && e.message ? e.message : e));
  let tekrar = false;
  const yeniden = (sn, neden) => {
    if (tekrar || canli !== c) return; tekrar = true;
    durum.baglanti = 'bekliyor';
    durum.mesaj = neden + ' ' + sn + ' sn sonra tekrar denenecek.';
    console.log(durum.mesaj);
    try { c.removeAllListeners(); c.disconnect(); } catch (e) {}
    tekrarZaman = setTimeout(baglantiBaslat, sn * 1000);
  };
  c.connect()
    .then(() => { if (canli !== c) return; durum.baglanti = 'bagli'; durum.mesaj = 'Bağlandı. Yayın dinleniyor.'; console.log('BAĞLANDI. Yayın dinleniyor, bu pencereyi kapatma.'); })
    .catch((e) => {
      const m = e && e.message ? e.message : String(e);
      const yayinYok = /offline|not live|LIVE_NOT|isn't online|çevrimiçi|room id|not found/i.test(m);
      yeniden(20, yayinYok ? 'Şu an yayında değilsin.' : 'Bağlanamadı (' + m + ').');
    });
  c.on('disconnected', () => yeniden(15, 'Bağlantı koptu.'));
}
function oturumKapat() {
  baglantiDurdur();
  ayar = { kullanici: ayar.kullanici || '', exeSurum: ayar.exeSurum };
  ayarKaydet();
  durum.bilgi = null; durum.mesaj = '';
}

// ---------- Siteye olay gönderme ----------
let gonderiyor = false;
async function gonder() {
  if (gonderiyor || !ayar.token) return;
  gonderiyor = true;
  try {
    const paket = kuyruk; kuyruk = [];
    const r = await fetch(SITE + '/api/kopru', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: ayar.token, olaylar: paket }, guvenli)
    });
    durum.site = 'tamam';
    if (r.status === 403) { console.log('Site oturumu kabul etmedi, tekrar giriş gerekiyor.'); oturumKapat(); }
    else if (r.status === 402) { durum.site = 'Deneme süresi bitti, abonelik gerekli.'; }
    else if (!r.ok) { durum.site = 'Site yanıtı: ' + r.status; }
  } catch (e) { durum.site = 'Siteye ulaşılamıyor'; }
  gonderiyor = false;
}
setInterval(gonder, 400);
setInterval(bilgiYenile, 60000);

// ---------- Yerel pencere ----------
const SAYFA = `<!doctype html><html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Tikrare Köprü</title><style>
:root{--bg:#0f0a1c;--kart:#1a1230;--cizgi:#3a2d63;--y:#e8ecff;--s:#a99fd0;--ac:#8f5bff;--ok:#2fe08a;--uy:#ffb84d;--hata:#ff6b7a}
*{box-sizing:border-box}body{margin:0;background:radial-gradient(1200px 600px at 20% -10%,#2a1a55,transparent),var(--bg);color:var(--y);font:16px/1.45 system-ui,Segoe UI,sans-serif;min-height:100vh}
.k{max-width:620px;margin:0 auto;padding:24px 16px 48px}
.ust{display:flex;align-items:center;gap:12px;margin-bottom:18px}
.logo{width:44px;height:44px;border-radius:12px;background:linear-gradient(135deg,#4a1d96,#9b5cff);display:grid;place-items:center;font-weight:800;border:2px solid #d7e1f5}
h1{font-size:22px;margin:0}h2{font-size:15px;margin:0 0 10px;color:var(--s);font-weight:600;text-transform:uppercase;letter-spacing:.04em}
.kart{background:var(--kart);border:1px solid var(--cizgi);border-radius:16px;padding:18px;margin-bottom:14px}
label{display:block;font-size:13px;color:var(--s);margin:10px 0 4px}
input{width:100%;padding:12px 14px;border-radius:10px;border:1px solid var(--cizgi);background:#120c24;color:var(--y);font-size:16px}
button{cursor:pointer;border:0;border-radius:10px;padding:12px 16px;font-size:15px;font-weight:700;background:var(--ac);color:#fff}
button.ince{background:#2a2050;color:var(--y);padding:8px 12px;font-size:13px}
button.tam{width:100%;margin-top:16px}
.rozet{display:inline-flex;align-items:center;gap:8px;padding:6px 12px;border-radius:999px;font-weight:700;font-size:14px;background:#2a2050}
.nokta{width:10px;height:10px;border-radius:50%;background:var(--s)}
.bagli .nokta{background:var(--ok);box-shadow:0 0 10px var(--ok)}.bekliyor .nokta{background:var(--uy)}
.say{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:12px}
.say div{background:#120c24;border-radius:10px;padding:10px;text-align:center}.say b{display:block;font-size:22px}.say span{font-size:12px;color:var(--s)}
.link{display:flex;align-items:center;gap:10px;padding:10px 0;border-top:1px solid var(--cizgi)}.link:first-of-type{border-top:0}
.link .ad{flex:1;min-width:0}.link .ad b{display:block;font-size:15px}.link .ad small{display:block;color:var(--s);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hata{color:var(--hata);margin-top:10px;min-height:20px;font-size:14px}.not{color:var(--s);font-size:13px}.gizli{display:none}
a{color:#b99bff}
</style></head><body><div class="k">
<div class="ust"><div class="logo">RR</div><div><h1>Tikrare Köprü</h1><div class="not" id="alt">Bu pencereyi yayın boyunca açık tut.</div></div></div>

<div id="giris" class="kart gizli"><h2>Giriş</h2>
<div class="not">Sitedeki Tikrare hesabınla giriş yap. Hesabın yoksa önce <a href="${SITE}" target="_blank">${SITE.replace('https://','')}</a> adresinden kayıt ol.</div>
<label>Tikrare kullanıcı adın</label><input id="u" autocomplete="username">
<label>Şifren</label><input id="p" type="password" autocomplete="current-password">
<label>TikTok kullanıcı adın (örn: rare.1964)</label><input id="t" placeholder="rare.1964">
<button class="tam" id="gir">Giriş yap ve başlat</button><div class="hata" id="gh"></div>
<div class="not">Şifren bu bilgisayara kaydedilmez.</div></div>

<div id="ana" class="gizli">
<div class="kart"><h2>Durum</h2>
<div id="rozet" class="rozet"><span class="nokta"></span><span id="rt">...</span></div>
<div class="not" id="msj" style="margin-top:8px"></div>
<div class="say"><div><b id="s1">0</b><span>hediye</span></div><div><b id="s2">0</b><span>beğeni</span></div><div><b id="s3">0</b><span>yorum</span></div></div>
<div class="not" id="abn" style="margin-top:10px"></div></div>

<div class="kart"><h2>TikTok hesabı</h2>
<div style="display:flex;gap:8px"><input id="t2" placeholder="rare.1964"><button id="tk">Kaydet</button></div></div>

<div class="kart"><h2>Linklerin (Live Studio'ya Link kaynağı olarak ekle)</h2><div id="linkler"></div></div>

<div class="kart" style="display:flex;gap:10px;flex-wrap:wrap"><button class="ince" id="panel">Panelimi aç (video ve ayarlar)</button><button class="ince" id="cik">Çıkış yap</button></div>
</div></div>
<script>
const H={'Content-Type':'application/json','X-Tikrare':'1'};
const $=(i)=>document.getElementById(i);
async function api(y,g){const r=await fetch(y,{method:g?'POST':'GET',headers:H,body:g?JSON.stringify(g):undefined});return r.json();}
const ADLAR=[['jeton','Jeton sıralaması'],['begeni','Beğeni sıralaması'],['enbuyuk','En büyük hediye'],['tts','Sesli yorum (TTS)'],['fisek','Havai fişek'],['kart','Hediye kartı (canlı)'],['video916','Hediye videosu 9:16'],['video43','Hediye videosu 4:3']];
function kopyala(m,d){const bit=()=>{d.textContent='Kopyalandı';setTimeout(()=>d.textContent='Kopyala',1500)};
 if(navigator.clipboard)navigator.clipboard.writeText(m).then(bit,()=>{});else{const a=document.createElement('textarea');a.value=m;document.body.appendChild(a);a.select();document.execCommand('copy');a.remove();bit();}}
let sonLink='';
function linkCiz(l){const s=JSON.stringify(l);if(s===sonLink)return;sonLink=s;$('linkler').innerHTML='';
 ADLAR.forEach(([k,ad])=>{if(!l[k])return;const d=document.createElement('div');d.className='link';
  d.innerHTML='<div class="ad"><b></b><small></small></div><button class="ince">Kopyala</button>';
  d.querySelector('b').textContent=ad;d.querySelector('small').textContent=l[k];
  const b=d.querySelector('button');b.onclick=()=>kopyala(l[k],b);$('linkler').appendChild(d);});}
async function tazele(){let d;try{d=await api('/durum');}catch(e){return;}
 $('giris').classList.toggle('gizli',d.girisli);$('ana').classList.toggle('gizli',!d.girisli);
 if(!d.girisli){if(d.kullanici&&!$('t').value)$('t').value=d.kullanici;return;}
 const r=$('rozet');r.className='rozet '+d.baglanti;
 $('rt').textContent=d.baglanti==='bagli'?'Bağlı, yayın dinleniyor':d.baglanti==='bekliyor'?'Yayın bekleniyor':'Kapalı';
 $('msj').textContent=(d.site&&d.site!=='tamam'?d.site+' · ':'')+(d.mesaj||'');
 $('s1').textContent=d.sayac.gift;$('s2').textContent=d.sayac.like;$('s3').textContent=d.sayac.chat;
 if(document.activeElement!==$('t2')&&!$('t2').value)$('t2').value=d.kullanici||'';
 if(d.bilgi){const a=d.bilgi.abonelik||{};$('abn').textContent=d.bilgi.kullanici+' · '+(a.durum==='deneme'?'Deneme: '+a.kalanGun+' gün kaldı':a.durum==='abone'?'Abonelik: '+a.kalanGun+' gün kaldı':a.durum==='admin'?'Yönetici hesabı':'Süre bitti, abonelik gerekli');linkCiz(d.bilgi.linkler||{});}}
$('gir').onclick=async()=>{$('gh').textContent='';const r=await api('/giris',{u:$('u').value,p:$('p').value,t:$('t').value});if(r.hata){$('gh').textContent=r.hata;return;}$('p').value='';tazele();};
$('p').addEventListener('keydown',(e)=>{if(e.key==='Enter')$('gir').click();});
$('tk').onclick=async()=>{await api('/tiktok',{t:$('t2').value});tazele();};
$('cik').onclick=async()=>{await api('/cikis',{});sonLink='';tazele();};
$('panel').onclick=()=>{window.open('${SITE}/panel.html','_blank');};
tazele();setInterval(tazele,2000);
</script></body></html>`;

function govdeOku(req) {
  return new Promise((ok) => {
    let s = '';
    req.on('data', (c) => { s += c; if (s.length > 1e5) req.destroy(); });
    req.on('end', () => { try { ok(JSON.parse(s || '{}')); } catch (e) { ok({}); } });
  });
}
function yanit(res, kod, veri, tip) {
  res.writeHead(kod, { 'Content-Type': tip || 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(typeof veri === 'string' ? veri : JSON.stringify(veri));
}

const sunucu = http.createServer(async (req, res) => {
  try {
    const host = String(req.headers.host || '');
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return yanit(res, 403, { hata: 'yasak' });
    if (req.method === 'GET' && (req.url === '/' || req.url.startsWith('/?'))) return yanit(res, 200, SAYFA, 'text/html; charset=utf-8');
    if (req.method === 'GET' && req.url === '/durum') {
      return yanit(res, 200, {
        girisli: !!ayar.token, kullanici: ayar.kullanici || '', baglanti: durum.baglanti, mesaj: durum.mesaj,
        sayac: durum.sayac, site: durum.site, bilgi: durum.bilgi
      });
    }
    if (req.method !== 'POST' || req.headers['x-tikrare'] !== '1') return yanit(res, 404, { hata: 'yok' });
    const g = await govdeOku(req);
    if (req.url === '/giris') {
      const tiktok = String(g.t || '').replace(/[@\s]/g, '').toLowerCase();
      if (!g.u || !g.p) return yanit(res, 200, { hata: 'Kullanıcı adı ve şifre gerekli.' });
      if (!tiktok) return yanit(res, 200, { hata: 'TikTok kullanıcı adını yaz.' });
      let r;
      try { r = await siteyeSor('/api/kopru-giris', { username: String(g.u).trim(), password: String(g.p), tiktok }); }
      catch (e) { return yanit(res, 200, { hata: 'Siteye ulaşılamadı. İnternetini kontrol et.' }); }
      if (r.durum !== 200) return yanit(res, 200, { hata: r.veri.hata || 'Giriş başarısız.' });
      ayar = { kullanici: tiktok, token: r.veri.token, exeSurum: ayar.exeSurum };
      ayarKaydet();
      durum.bilgi = { kullanici: r.veri.kullanici, abonelik: r.veri.abonelik, linkler: r.veri.linkler };
      durum.sayac = { gift: 0, like: 0, chat: 0, member: 0 };
      baglantiBaslat();
      return yanit(res, 200, { tamam: true });
    }
    if (req.url === '/tiktok') {
      const t = String(g.t || '').replace(/[@\s]/g, '').toLowerCase();
      if (t && ayar.token) { ayar.kullanici = t; ayarKaydet(); baglantiBaslat(); siteyeSor('/api/kopru-bilgi', { token: ayar.token, tiktok: t }).catch(() => {}); }
      return yanit(res, 200, { tamam: true });
    }
    if (req.url === '/cikis') { oturumKapat(); return yanit(res, 200, { tamam: true }); }
    yanit(res, 404, { hata: 'yok' });
  } catch (e) { yanit(res, 500, { hata: String(e && e.message || e) }); }
});
sunucu.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    console.log('Köprü zaten açık! Açık olan pencereyi kullan.');
    tarayiciAc();
    setTimeout(() => process.exit(0), 5000);
  } else hataGoster(e);
});

// ---------- Otomatik güncelleme (sadece program açılırken, yayın başlamadan önce) ----------
const GH_SURUM = 'https://api.github.com/repos/tikrare/Tikrare/releases/tags/indir';
function zamanAsimli(ms) { return typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined; }
async function guncelle() {
  if (!process.pkg) return;                       // yalnızca exe iken
  const exe = process.execPath;
  const eski = exe + '.eski';
  try { if (fs.existsSync(eski)) fs.unlinkSync(eski); } catch (e) {}
  try {
    console.log('Güncelleme kontrol ediliyor...');
    const r = await fetch(GH_SURUM, { headers: { 'User-Agent': 'tikrare', Accept: 'application/vnd.github+json' }, signal: zamanAsimli(8000) });
    if (!r.ok) { console.log('Güncelleme bilgisi alınamadı (' + r.status + '), devam ediliyor.'); return; }
    const j = await r.json();
    const dosya = (j.assets || []).find((x) => /\.exe$/i.test(x.name));
    if (!dosya) return;
    const sonId = String(dosya.id) + '|' + dosya.updated_at;
    if (!ayar.exeSurum) { ayar.exeSurum = sonId; ayarKaydet(); console.log('Sürüm kaydedildi.'); return; }  // ilk açılış: bu exe en son sürüm sayılır
    if (ayar.exeSurum === sonId) { console.log('Program güncel.'); return; }
    console.log('Yeni sürüm bulundu, indiriliyor (birkaç saniye)...');
    const d = await fetch(dosya.browser_download_url, { headers: { 'User-Agent': 'tikrare' }, signal: zamanAsimli(120000) });
    if (!d.ok) { console.log('İndirilemedi (' + d.status + '), eski sürümle devam.'); return; }
    const veri = Buffer.from(await d.arrayBuffer());
    if (veri.length < 5 * 1024 * 1024 || veri[0] !== 0x4d || veri[1] !== 0x5a) { console.log('İndirilen dosya geçersiz, eski sürümle devam.'); return; }
    const yeni = exe + '.yeni';
    fs.writeFileSync(yeni, veri);
    fs.renameSync(exe, eski);                      // çalışan exe yeniden adlandırılabilir
    try { fs.renameSync(yeni, exe); } catch (e) { try { fs.renameSync(eski, exe); } catch (x) {} throw e; }
    ayar.exeSurum = sonId; ayarKaydet();
    console.log('Güncellendi. Program yeniden açılıyor...');
    exec('cmd /c ping -n 3 127.0.0.1 >nul & start "" "' + exe + '"', { windowsHide: true });
    setTimeout(() => process.exit(0), 300);
    await new Promise(() => {});                   // çıkış bekleniyor, devam etme
  } catch (e) { console.log('Güncelleme atlandı: ' + (e && e.message ? e.message : e)); }
}

function baslat() {
  sunucu.listen(PORT, '127.0.0.1', () => {
    console.log('Tikrare köprü hazır: http://127.0.0.1:' + PORT);
    console.log('Pencere tarayıcıda açılıyor. Bu siyah pencereyi KAPATMA (kapatırsan köprü durur).');
    tarayiciAc();
    if (ayar.token && ayar.kullanici) { bilgiYenile(); baglantiBaslat(); }
  });
}
guncelle().then(baslat, baslat);
