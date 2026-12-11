// Tikrare Köprü: TikTok yayınına BU bilgisayardan bağlanır, olayları siteye iletir.
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const lib = require('tiktok-live-connector');
const Baglanti = lib.TikTokLiveConnection || lib.WebcastPushConnection;

// Program (.exe) olarak çalışırken ayar dosyası exe'nin yanına kaydedilir
const KLASOR = process.pkg ? path.dirname(process.execPath) : __dirname;
const AYAR = path.join(KLASOR, 'ayar.json');
const SITE = 'https://tikrare.onrender.com';

function sor(soru) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((ok) => rl.question(soru, (c) => { rl.close(); ok(c.trim()); }));
}

function tokenBul(metin) {
  const m = String(metin).match(/[0-9a-f]{32}/i);
  return m ? m[0].toLowerCase() : '';
}

const guvenli = (k, v) => (typeof v === 'bigint' ? v.toString() : v);

// Aynı anda iki köprü penceresi açılırsa her olay iki kez sayılır; bunu engelle
require('net').createServer().on('error', () => {
  console.log('Köprü zaten açık! Diğer pencereyi kapat ve bunu tekrar başlat.');
  setTimeout(() => process.exit(1), 8000);
}).listen(47831, '127.0.0.1');

async function main() {
  let ayar = {};
  try { ayar = JSON.parse(fs.readFileSync(AYAR, 'utf8')); } catch (e) {}
  if (!ayar.kullanici) ayar.kullanici = (await sor('TikTok kullanıcı adın (örn: rare.1964): ')).replace(/[@\s]/g, '').toLowerCase();
  if (!ayar.token) {
    for (;;) {
      ayar.token = tokenBul(await sor('Sitendeki jeton sıralama bağlantısını buraya yapıştır: '));
      if (ayar.token) break;
      console.log('Bağlantıda 32 karakterlik kod bulunamadı, tekrar dene.');
    }
  }
  fs.writeFileSync(AYAR, JSON.stringify(ayar, null, 2));
  console.log('Ayar kaydedildi. Değiştirmek için ayar.json dosyasını sil.\n');

  let kuyruk = [];
  let gonderiyor = false;
  async function gonder() {
    if (gonderiyor) return;
    gonderiyor = true;
    try {
      const paket = kuyruk; kuyruk = [];
      const r = await fetch(SITE + '/api/kopru', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: ayar.token, olaylar: paket }, guvenli)
      });
      if (r.status === 403) console.log('Site token kabul etmedi. ayar.json dosyasını silip tekrar başlat.');
      else if (!r.ok) console.log('Site yanıtı:', r.status);
    } catch (e) {
      console.log('Siteye ulaşılamadı:', e.message);
    }
    gonderiyor = false;
  }
  setInterval(() => { if (kuyruk.length || true) gonder(); }, 400);

  function bagla() {
    console.log('TikTok’a bağlanılıyor: @' + ayar.kullanici + ' ...');
    const canli = new Baglanti(ayar.kullanici, { processInitialData: false, fetchRoomInfoOnConnect: true });
    ['gift', 'like', 'member', 'chat', 'streamEnd'].forEach((olay) => {
      canli.on(olay, (veri) => { kuyruk.push({ olay, veri }); if (kuyruk.length > 2000) kuyruk.shift(); });
    });
    canli.on('error', (e) => console.log('Olay hatası:', e && e.message ? e.message : e));
    let tekrar = false;
    const yeniden = (sn, neden) => {
      if (tekrar) return; tekrar = true;
      console.log(neden + ' ' + sn + ' sn sonra tekrar denenecek.');
      try { canli.removeAllListeners(); canli.disconnect(); } catch (e) {}
      setTimeout(bagla, sn * 1000);
    };
    canli.connect()
      .then(() => console.log('BAĞLANDI. Yayın dinleniyor, bu pencereyi kapatma.'))
      .catch((e) => yeniden(20, 'Bağlanamadı (' + (e && e.message ? e.message : e) + ').'));
    canli.on('disconnected', () => yeniden(15, 'Bağlantı koptu.'));
  }
  bagla();
}
main().catch((e) => { console.log('Hata:', e && e.message ? e.message : e); setTimeout(() => process.exit(1), 15000); });
