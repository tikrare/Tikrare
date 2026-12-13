const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const path = require('path');
const zlib = require('zlib');
const fs = require('fs');
const http = require('http');
const multer = require('multer');
const { Server } = require('socket.io');
const tiktokKutuphane = require('tiktok-live-connector');
const Baglanti = tiktokKutuphane.TikTokLiveConnection || tiktokKutuphane.WebcastPushConnection;
const db = require('./db');

const DATA_DIR = process.env.DATA_DIR || __dirname;
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

db.exec(`
CREATE TABLE IF NOT EXISTS izleyici_videolar (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  izleyici TEXT NOT NULL,
  tetik TEXT NOT NULL,
  file_name TEXT NOT NULL,
  format TEXT NOT NULL DEFAULT '916'
);
`);

db.exec(`CREATE TABLE IF NOT EXISTS tts_kisi (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  izleyici TEXT NOT NULL,
  ses TEXT NOT NULL DEFAULT 'erkek',
  UNIQUE(user_id, izleyici)
);`);

for (const [c, v] of [['tts_ses', 'erkek'], ['tts_kosul', 'abone'], ['tts_hiz', '1'], ['begeni_renk', 'karisik'], ['begeni_sekil', 'daire'], ['begeni_efekt', 'nefes']]) {
  try { db.exec("ALTER TABLE users ADD COLUMN " + c + " TEXT NOT NULL DEFAULT '" + v + "'"); } catch (e) { /* sütun zaten var */ }
}
// ---------- Abonelik: ilk 7 gün ücretsiz deneme ----------
const DENEME_GUN = 7;
const GUN_MS = 24 * 60 * 60 * 1000;
try { db.exec('ALTER TABLE users ADD COLUMN kayit_zaman INTEGER NOT NULL DEFAULT 0'); } catch (e) { /* var */ }
try { db.exec('ALTER TABLE users ADD COLUMN abonelik_bitis INTEGER NOT NULL DEFAULT 0'); } catch (e) { /* var */ }
db.prepare('UPDATE users SET kayit_zaman = ? WHERE kayit_zaman = 0').run(Date.now());

// durum: 'deneme' | 'abone' | 'bitti' | 'admin'
function abonelikDurum(k) {
  if (!k) return { durum: 'bitti', kalanGun: 0, aktif: false };
  if (k.is_admin) return { durum: 'admin', kalanGun: 9999, aktif: true };
  const simdi = Date.now();
  const denemeBitis = (k.kayit_zaman || 0) + DENEME_GUN * GUN_MS;
  const abone = k.abonelik_bitis || 0;
  if (abone > simdi) return { durum: 'abone', kalanGun: Math.ceil((abone - simdi) / GUN_MS), bitis: abone, aktif: true };
  if (denemeBitis > simdi) return { durum: 'deneme', kalanGun: Math.ceil((denemeBitis - simdi) / GUN_MS), bitis: denemeBitis, aktif: true };
  return { durum: 'bitti', kalanGun: 0, aktif: false };
}
function aboneAktifMi(k) { return abonelikDurum(k).aktif; }

try { db.exec("ALTER TABLE users ADD COLUMN begeni_stil TEXT NOT NULL DEFAULT 'klasik'"); } catch (e) { /* sütun zaten var */ }
try { db.exec("ALTER TABLE users ADD COLUMN begeni_logo TEXT NOT NULL DEFAULT ''"); } catch (e) { /* sütun zaten var */ }
try { db.exec("ALTER TABLE users ADD COLUMN jeton_stil TEXT NOT NULL DEFAULT 'klasik'"); } catch (e) { /* sütun zaten var */ }

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(session({
  secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 30 * 24 * 3600 * 1000 }
}));

const sunucu = http.createServer(app);
const io = new Server(sunucu);

const kopruSon = {};      // token -> köprüden son veri zamanı
function kopruAktifMi(token) { return kopruSon[token] && Date.now() - kopruSon[token] < 60000; }
const baglantilar = {};   // token -> TikTok bağlantısı
const sayaclar = {};      // token -> { jeton: {}, begeni: {} }
const durumlar = {};      // token -> { durum, mesaj }

// ---------- Kayıt ve giriş ----------
function girisGerekli(req, res, next) {
  if (!req.session.userId) return res.status(401).json({ hata: 'Giriş yapmalısın.' });
  next();
}

app.post('/api/kayit', (req, res) => {
  const { username, password } = req.body;
  if (!username || !password || password.length < 6) {
    return res.status(400).json({ hata: 'Kullanıcı adı ve en az 6 karakterli şifre gerekli.' });
  }
  const var_mi = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
  if (var_mi) return res.status(400).json({ hata: 'Bu kullanıcı adı alınmış.' });
  const hash = bcrypt.hashSync(password, 10);
  const token = crypto.randomBytes(16).toString('hex');
  const sonuc = db.prepare('INSERT INTO users (username, password_hash, token, kayit_zaman) VALUES (?, ?, ?, ?)')
    .run(username, hash, token, Date.now());
  req.session.userId = sonuc.lastInsertRowid;
  res.json({ tamam: true });
});

app.post('/api/giris', (req, res) => {
  const { username, password } = req.body;
  const kullanici = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!kullanici || !bcrypt.compareSync(password, kullanici.password_hash)) {
    return res.status(401).json({ hata: 'Kullanıcı adı veya şifre yanlış.' });
  }
  if (kullanici.engelli) return res.status(403).json({ hata: 'Hesabın engellendi.' });
  req.session.userId = kullanici.id;
  res.json({ tamam: true });
});

// ---------- Tikrare programı (exe) için giriş ----------
const kopruGirisDeneme = {};   // ip -> [zamanlar]
function kopruLinkler(req, token) {
  const kok = 'https://' + req.get('host');
  return {
    jeton: kok + '/siralama/jeton/' + token,
    begeni: kok + '/siralama/begeni/' + token,
    enbuyuk: kok + '/siralama/enbuyuk/' + token,
    tts: kok + '/tts/' + token,
    video916: kok + '/v/916/' + token,
    video43: kok + '/v/43/' + token,
    fisek: kok + '/v/fisek/' + token,
    kart: kok + '/v/kart/' + token
  };
}
app.post('/api/kopru-giris', (req, res) => {
  const ip = req.ip || '';
  const simdi = Date.now();
  const liste = (kopruGirisDeneme[ip] = (kopruGirisDeneme[ip] || []).filter((t) => simdi - t < 10 * 60 * 1000));
  if (liste.length >= 15) return res.status(429).json({ hata: 'Çok fazla deneme. 10 dakika sonra tekrar dene.' });
  liste.push(simdi);
  const { username, password, tiktok } = req.body || {};
  const k = db.prepare('SELECT * FROM users WHERE username = ?').get(String(username || ''));
  if (!k || !bcrypt.compareSync(String(password || ''), k.password_hash)) {
    return res.status(401).json({ hata: 'Kullanıcı adı veya şifre yanlış.' });
  }
  if (k.engelli) return res.status(403).json({ hata: 'Hesabın engellendi.' });
  const ad = String(tiktok || '').replace(/[@\s]/g, '').toLowerCase();
  if (ad) db.prepare('UPDATE users SET tiktok_username = ? WHERE id = ?').run(ad, k.id);
  res.json({ token: k.token, kullanici: k.username, abonelik: abonelikDurum(k), linkler: kopruLinkler(req, k.token) });
});
app.post('/api/kopru-bilgi', (req, res) => {
  const { token, tiktok } = req.body || {};
  const k = typeof token === 'string' ? db.prepare('SELECT * FROM users WHERE token = ?').get(token) : null;
  if (!k || k.engelli) return res.status(403).json({ hata: 'geçersiz' });
  const ad = String(tiktok || '').replace(/[@\s]/g, '').toLowerCase();
  if (ad) db.prepare('UPDATE users SET tiktok_username = ? WHERE id = ?').run(ad, k.id);
  res.json({ kullanici: k.username, abonelik: abonelikDurum(k), linkler: kopruLinkler(req, k.token) });
});

app.post('/api/cikis', (req, res) => {
  req.session.destroy(() => res.json({ tamam: true }));
});

// ---------- Video yükleme ve eşleştirme ----------
const depo = multer.diskStorage({
  destination: UPLOAD_DIR,
  filename: (req, file, cb) => {
    const uzanti = path.extname(file.originalname);
    cb(null, crypto.randomBytes(12).toString('hex') + uzanti);
  }
});
const yukle = multer({
  storage: depo,
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, file.mimetype.startsWith('video/') || /\.(mp4|webm|mov|mkv|m4v|avi)$/i.test(file.originalname))
});

app.get('/api/ben', girisGerekli, (req, res) => {
  const k = db.prepare('SELECT username, tiktok_username, token, is_admin, kayit_zaman, abonelik_bitis FROM users WHERE id = ?')
    .get(req.session.userId);
  const videolar = db.prepare('SELECT id, gift_name, file_name, format FROM gift_videos WHERE user_id = ?')
    .all(req.session.userId);
  const izleyiciVideolar = db.prepare('SELECT id, izleyici, tetik, format FROM izleyici_videolar WHERE user_id = ? ORDER BY id DESC')
    .all(req.session.userId);
  const kok = req.protocol + '://' + req.get('host');
  res.json({
    kullanici: k.username,
    abonelik: abonelikDurum(k),
    tiktok: k.tiktok_username,
    videolar,
    izleyiciVideolar,
    linkler: {
      video916: kok + '/v/916/' + k.token,
      video43: kok + '/v/43/' + k.token,
      jeton: kok + '/siralama/jeton/' + k.token,
      begeni: kok + '/siralama/begeni/' + k.token,
      enbuyuk: kok + '/siralama/enbuyuk/' + k.token,
      tts: kok + '/tts/' + k.token,
      fisek: kok + '/v/fisek/' + k.token,
      kart: kok + '/v/kart/' + k.token
    }
  });
});

app.post('/api/tiktok-kullanici', girisGerekli, (req, res) => {
  const ad = (req.body.tiktok || '').replace('@', '').trim();
  db.prepare('UPDATE users SET tiktok_username = ? WHERE id = ?').run(ad, req.session.userId);
  res.json({ tamam: true });
});

app.post('/api/video', girisGerekli, yukle.array('video', 100), (req, res) => {
  const hediye = (req.body.hediye || '').trim().toLowerCase();
  const bicim = req.body.bicim === '43' ? '43' : '916';
  const dosyalar = req.files || [];
  if (!dosyalar.length || !hediye) {
    return res.status(400).json({ hata: 'Hediye adı ve en az bir video dosyası gerekli.' });
  }
  const ekle = db.prepare('INSERT INTO gift_videos (user_id, gift_name, file_name, format) VALUES (?, ?, ?, ?)');
  dosyalar.forEach((d) => ekle.run(req.session.userId, hediye, d.filename, bicim));
  console.log('video kaydedildi:', req.session.userId, hediye, dosyalar.length + ' dosya, klasor=' + UPLOAD_DIR);
  // H.265/HEVC kodlu videolar Live Studio'da donabilir: uyar
  const hevc = [];
  dosyalar.forEach((d) => {
    try {
      const fd = fs.openSync(d.path, 'r'), boy = fs.fstatSync(fd).size, n = Math.min(boy, 1024 * 1024);
      const bas = Buffer.alloc(n), son = Buffer.alloc(n);
      fs.readSync(fd, bas, 0, n, 0); fs.readSync(fd, son, 0, n, Math.max(0, boy - n)); fs.closeSync(fd);
      if (/hvc1|hev1/.test(bas.toString('latin1')) || /hvc1|hev1/.test(son.toString('latin1'))) hevc.push(d.originalname);
    } catch (e) {}
  });
  res.json({ tamam: true, adet: dosyalar.length, hevc });
});

const TETIKLER = ['giris', 'yorum', 'hediye'];

app.post('/api/izleyici-video', girisGerekli, yukle.single('video'), (req, res) => {
  const izleyici = (req.body.izleyici || '').replace('@', '').trim().toLowerCase();
  const tetik = TETIKLER.includes(req.body.tetik) ? req.body.tetik : 'giris';
  const bicim = req.body.bicim === '43' ? '43' : '916';
  if (!req.file || !izleyici) {
    return res.status(400).json({ hata: 'İzleyici adı ve video dosyası gerekli.' });
  }
  db.prepare('INSERT INTO izleyici_videolar (user_id, izleyici, tetik, file_name, format) VALUES (?, ?, ?, ?, ?)')
    .run(req.session.userId, izleyici, tetik, req.file.filename, bicim);
  res.json({ tamam: true });
});

app.delete('/api/izleyici-video/:id', girisGerekli, (req, res) => {
  const v = db.prepare('SELECT * FROM izleyici_videolar WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.session.userId);
  if (!v) return res.status(404).json({ hata: 'Bulunamadı.' });
  fs.unlink(path.join(UPLOAD_DIR, v.file_name), () => {});
  db.prepare('DELETE FROM izleyici_videolar WHERE id = ?').run(v.id);
  res.json({ tamam: true });
});


// Test: panelden bir hediye gelmiş gibi video ve havai fişek oynatır
function testHediyeAdres(uid, gift) {
  const k = db.prepare('SELECT token, username FROM users WHERE id = ?').get(uid);
  return k;
}
app.post('/api/video-test', girisGerekli, (req, res) => {
  const v = db.prepare('SELECT * FROM gift_videos WHERE id = ? AND user_id = ?').get(req.body.id, req.session.userId);
  if (!v) return res.status(404).json({ hata: 'Bulunamadı.' });
  const k = testHediyeAdres(req.session.userId);
  io.to(k.token).emit('video-oynat', { dosya: '/uploads/' + v.file_name, bicim: v.format, gonderen: 'Test', kullanici: k.username, resim: '', hediye: v.gift_name });
  res.json({ tamam: true });
});
app.post('/api/fisek-test', girisGerekli, (req, res) => {
  const k = testHediyeAdres(req.session.userId);
  const kat = hediyeListesi.find((h) => h.resim);
  io.to(k.token).emit('fisek', { ad: 'Test', kullanici: 'test', resim: '', hediye: kat ? kat.ad : 'Rose', hediyeResim: kat ? kat.resim : '', adet: 1 });
  res.json({ tamam: true });
});

app.delete('/api/video/:id', girisGerekli, (req, res) => {
  const v = db.prepare('SELECT * FROM gift_videos WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.session.userId);
  if (!v) return res.status(404).json({ hata: 'Bulunamadı.' });
  fs.unlink(path.join(UPLOAD_DIR, v.file_name), () => {});
  db.prepare('DELETE FROM gift_videos WHERE id = ?').run(v.id);
  res.json({ tamam: true });
});

// ---------- En büyük tek hediye (yayın boyunca kalır) ----------
const enBuyukler = {}; // token -> { kimlik, ad, resim, hediye, hediyeResim, deger }

// Hediyenin hareketli görseli (varsa): mp4/webm/gif/animasyonlu webp adresi arar
function animTara(o, derin, bulunan, yol) {
  if (!o || typeof o !== 'object' || derin > 6) return;
  for (const k of Object.keys(o)) {
    const v = o[k];
    if (/user|profile|avatar|anchor|sender|badge|owner/i.test(k)) continue;
    if (typeof v === 'string' && /^(https?:)?\/\//.test(v)) bulunan.push({ yol: yol + '.' + k, url: v.replace(/^http:\/\//, 'https://') });
    else if (Array.isArray(v)) v.forEach((x, i) => { if (typeof x === 'string' && /^(https?:)?\/\//.test(x)) bulunan.push({ yol: yol + '.' + k + '[' + i + ']', url: x.replace(/^http:\/\//, 'https://') }); else animTara(x, derin + 1, bulunan, yol + '.' + k); });
    else if (v && typeof v === 'object') animTara(v, derin + 1, bulunan, yol + '.' + k);
  }
}
function bulAnahtar(o, anahtar, derin) {
  if (!o || typeof o !== 'object' || derin > 6) return null;
  if (o[anahtar] !== undefined) return o[anahtar];
  for (const k of Object.keys(o)) {
    if (/user|profile|avatar|anchor|sender|badge|owner/i.test(k)) continue;
    const r = bulAnahtar(o[k], anahtar, derin + 1); if (r) return r;
  }
  return null;
}
function animAdresi(ham) {
  const l = [];
  if (ham) {
    animTara(ham.giftDetails || ham.extendedGiftInfo || {}, 0, l, 'g');
    animTara(ham.giftEffect || {}, 0, l, 'efekt');
    animTara(ham.asset || {}, 0, l, 'asset');
    // effectExtra / resourceUri bazen düz alan olarak gelir
    ['resourceUri', 'resource_uri'].forEach((k) => { if (typeof ham[k] === 'string' && /^https?:/.test(ham[k])) l.push({ yol: k, url: ham[k] }); });
  }
  const zip = l.find((x) => /\.zip(\?|$)/i.test(x.url));
  // TikTok'un kendi hareketli hediye videoları: videoResourceList içinde (uzantısız adresler)
  const vlist = bulAnahtar(ham, 'videoResourceList', 0);
  if (Array.isArray(vlist) && vlist.length) {
    const adaylar = vlist.map((it) => {
      const u = it && it.videoUrl && (it.videoUrl.urlList || it.videoUrl.url_list);
      const url = Array.isArray(u) ? u.find((x) => typeof x === 'string' && x) : '';
      const sayi = (k) => Number(it && it[k]) || 0;
      return { it, url: url ? url.replace(/^http:\/\//, 'https://') : '', puan: Math.max(sayi('height'), sayi('videoHeight'), sayi('width')) };
    }).filter((x) => x.url);
    if (adaylar.length) {
      adaylar.sort((a, b) => b.puan - a.puan);
      return { url: adaylar[0].url, tur: 'video', liste: l, zip: zip ? zip.url : '', videolar: adaylar.map((x) => sade(x.it, 2)) };
    }
  }
  const video = l.find((x) => /\.(mp4|webm)(\?|$)/i.test(x.url));
  if (video) return { url: video.url, tur: 'video', liste: l, zip: zip ? zip.url : '' };
  const hareketli = l.find((x) => /\.(gif)(\?|$)/i.test(x.url) || (/anim|effect|resource|dynamic/i.test(x.yol) && /\.(webp|gif)(\?|$)/i.test(x.url)));
  if (hareketli) return { url: hareketli.url, tur: 'resim', liste: l, zip: zip ? zip.url : '' };
  return { url: '', tur: '', liste: l, zip: zip ? zip.url : '' };
}

// ---- TikTok hediye animasyon paketi (.zip): indir, aç, içindeki videoyu bul ----
const ANIM_KLASOR = path.join(UPLOAD_DIR, 'anim');
const animSonuc = {};   // zip adresi -> { url, tur } | null (başarısız) | 'bekliyor'
function zipAc(buf, hedef) {
  // Basit zip okuyucu (merkezi dizin + zlib); yalnızca saklı ve deflate yöntemleri
  let e = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i--) { if (buf.readUInt32LE(i) === 0x06054b50) { e = i; break; } }
  if (e < 0) throw new Error('zip bitişi bulunamadı');
  const adet = buf.readUInt16LE(e + 10); let p = buf.readUInt32LE(e + 16); const dosyalar = [];
  let toplam = 0;
  for (let k = 0; k < adet; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const yontem = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const ad = buf.slice(p + 46, p + 46 + buf.readUInt16LE(p + 28)).toString('utf8');
    const ekstra = buf.readUInt16LE(p + 30), yorum = buf.readUInt16LE(p + 32), yerel = buf.readUInt32LE(p + 42);
    p += 46 + buf.readUInt16LE(p + 28) + ekstra + yorum;
    if (ad.endsWith('/') || ad.includes('..')) continue;
    toplam += usize; if (toplam > 80 * 1024 * 1024) throw new Error('paket çok büyük');
    const bas = yerel + 30 + buf.readUInt16LE(yerel + 26) + buf.readUInt16LE(yerel + 28);
    const ham = buf.slice(bas, bas + csize);
    const veri = yontem === 0 ? ham : (yontem === 8 ? zlib.inflateRawSync(ham) : null);
    if (!veri) continue;
    const hedefDosya = path.join(hedef, ad.replace(/[^A-Za-z0-9._\/-]/g, '_'));
    fs.mkdirSync(path.dirname(hedefDosya), { recursive: true });
    fs.writeFileSync(hedefDosya, veri);
    dosyalar.push({ ad, boyut: veri.length });
  }
  return dosyalar;
}
async function animPaketiHazirla(zipUrl, hediyeAdi, bitince) {
  if (!zipUrl || animSonuc[zipUrl] !== undefined) return;
  animSonuc[zipUrl] = 'bekliyor';
  try {
    const kod = crypto.createHash('md5').update(zipUrl).digest('hex').slice(0, 12);
    const hedef = path.join(ANIM_KLASOR, kod);
    const kontrol = new AbortController(); const zaman = setTimeout(() => kontrol.abort(), 30000);
    const r = await fetch(zipUrl, { signal: kontrol.signal }); clearTimeout(zaman);
    if (!r.ok) throw new Error('indirilemedi: ' + r.status);
    const buf = Buffer.from(await r.arrayBuffer());
    const dosyalar = zipAc(buf, hedef);
    console.log('animasyon paketi [' + hediyeAdi + ']: ' + dosyalar.map((d) => d.ad + ' (' + d.boyut + ')').join(', '));
    const vid = dosyalar.find((d) => /\.(mp4|webm)$/i.test(d.ad));
    animSonuc[zipUrl] = vid ? { url: '/uploads/anim/' + kod + '/' + vid.ad.replace(/[^A-Za-z0-9._\/-]/g, '_'), tur: 'video' } : null;
    if (animSonuc[zipUrl] && bitince) bitince(animSonuc[zipUrl]);
  } catch (e) {
    console.log('animasyon paketi alinamadi [' + hediyeAdi + ']:', e && e.message ? e.message : e);
    animSonuc[zipUrl] = null;
  }
}

// Kullanıcının bu hediye için yüklediği videonun adresi (yoksa boş)
function yukluVideo(token, hediyeAdi) {
  try {
    if (!hediyeAdi) return '';
    const k = db.prepare('SELECT id FROM users WHERE token = ?').get(token);
    if (!k) return '';
    const v = db.prepare('SELECT file_name FROM gift_videos WHERE user_id = ? AND lower(gift_name) = lower(?) ORDER BY id LIMIT 1').get(k.id, String(hediyeAdi).trim());
    return v ? '/uploads/' + v.file_name : '';
  } catch (e) { return ''; }
}

function enBuyukGuncelle(token, veri, deger, hediyeResim, anim) {
  if (!(deger > 0)) return;
  const mevcut = enBuyukler[token];
  // Yalnızca daha büyük tek hediye yer değiştirir; eşit değerde ilk atan kalır
  if (mevcut && deger <= mevcut.deger) return;
  enBuyukler[token] = {
    kimlik: veri.kimlik, ad: veri.nickname, resim: veri.profilePictureUrl || '',
    hediye: veri.giftName || '', hediyeResim: hediyeResim || '', deger,
    anim: (anim && anim.url) || '', animTur: (anim && anim.tur) || '',
    video: yukluVideo(token, veri.giftName)
  };
  io.to(token).emit('en-buyuk', enBuyukler[token]);
}

// Yayın bitince tüm sayaçları sıfırla (jeton, beğeni, en büyük hediye)
function yayinSifirla(token) {
  const bos = !sayaclar[token] || (!Object.keys(sayaclar[token].jeton).length && !Object.keys(sayaclar[token].begeni).length);
  if (bos && !enBuyukler[token]) return;
  sayaclar[token] = { jeton: {}, begeni: {} };
  delete enBuyukler[token];
  io.to(token).emit('jeton-liste', []);
  io.to(token).emit('begeni-liste', []);
  io.to(token).emit('en-buyuk', null);
  console.log('Yayin bitti, sayaclar sifirlandi: ' + token.slice(0, 6));
}
// Köprü 10 dakikadan uzun süre sessizse (program kapatıldı) yayın bitti sayılır
setInterval(() => {
  Object.keys(kopruSon).forEach((t) => {
    if (Date.now() - kopruSon[t] > 10 * 60 * 1000) { yayinSifirla(t); delete kopruSon[t]; }
  });
}, 60 * 1000);

// ---------- TikTok canlı bağlantısı ve sayaçlar ----------
io.on('connection', (soket) => {
  soket.on('katil', (token) => {
    if (typeof token !== 'string') return;
    const sahip = db.prepare('SELECT is_admin, engelli, kayit_zaman, abonelik_bitis FROM users WHERE token = ?').get(token);
    if (sahip && !sahip.engelli && !aboneAktifMi(sahip)) { soket.emit('abonelik-bitti'); return; }
    soket.join(token);
    if (enBuyukler[token]) soket.emit('en-buyuk', enBuyukler[token]);
    const s = sayaclar[token];
    if (s) {
      soket.emit('jeton-liste', enIyiler(s.jeton, 5));
      soket.emit('begeni-liste', enIyiler(s.begeni, 10));
    }
  });
});

// Süresi biten kullanıcıların açık sayfalarını kapat (5 dakikada bir)
setInterval(() => {
  try {
    db.prepare('SELECT token, is_admin, kayit_zaman, abonelik_bitis FROM users').all().forEach((k) => {
      if (aboneAktifMi(k)) return;
      io.in(k.token).emit('abonelik-bitti');
      io.in(k.token).disconnectSockets(true);
      if (baglantilar[k.token]) { try { baglantilar[k.token].disconnect(); } catch (e) {} delete baglantilar[k.token]; }
    });
  } catch (e) { console.log('abonelik kontrol hatasi', e.message); }
}, 5 * 60 * 1000);

function enIyiler(nesne, adet) {
  return Object.values(nesne).sort((a, b) => b.toplam - a.toplam).slice(0, adet);
}

// ---------- Hediye listesi (panelde resimli seçici için) ----------
let hediyeListesi = [];
let hediyeZaman = 0;
let hediyeSonDeneme = 0;
let hediyeYukleniyor = null;
const bilinenHediyeler = {};   // yayında görülen hediyeler (yedek kaynak)

const HAZIR_HEDIYELER = ['Rose', 'TikTok', 'Finger Heart', 'GG', 'Doughnut', 'Ice Cream Cone', 'Hand Hearts', 'Perfume',
  'Confetti', 'Sunglasses', 'Money Gun', 'Swan', 'Galaxy', 'Lion', 'Universe', 'TikTok Universe', 'Train', 'Drama Queen',
  'Interstellar', 'Sports Car'];

function resimAdresi(g) {
  if (!g || typeof g !== 'object') return '';
  const adaylar = [
    g.image && (g.image.url_list || g.image.urlList || g.image.urls),
    g.icon && (g.icon.url_list || g.icon.urlList || g.icon.urls),
    g.giftPictureUrl, g.image_url, g.imageUrl,
    g.image && g.image.url, g.icon && g.icon.url
  ];
  for (let a of adaylar) {
    if (Array.isArray(a)) a = a.find((x) => typeof x === 'string' && x);
    if (typeof a === 'string' && a) return a.replace(/^http:\/\//, 'https://');
  }
  return resimTara(g, 0, false);
}

// Hediye nesnesinin içinde (hangi adla saklanmış olursa olsun) resim adresini ara.
// Kişiye ait (profil/avatar) alanlar atlanır.
function resimTara(o, derin, icindeResim) {
  if (!o || typeof o !== 'object' || derin > 5) return '';
  if (Array.isArray(o)) {
    for (const x of o) {
      if (typeof x === 'string' && /^(https?:)?\/\//.test(x) && icindeResim) return x.replace(/^http:\/\//, 'https://');
      const r = resimTara(x, derin + 1, icindeResim); if (r) return r;
    }
    return '';
  }
  const anahtarlar = Object.keys(o);
  // önce resim/ikon adlı alanlar
  anahtarlar.sort((a, b) => (/image|icon|picture|pic|img/i.test(b) ? 1 : 0) - (/image|icon|picture|pic|img/i.test(a) ? 1 : 0));
  for (const k of anahtarlar) {
    if (/user|profile|avatar|anchor|sender|badge|owner/i.test(k)) continue;
    const v = o[k];
    const resimAlani = icindeResim || /image|icon|picture|pic|img/i.test(k);
    if (typeof v === 'string') {
      if (/^(https?:)?\/\//.test(v) && (resimAlani || /\.(png|webp|jpe?g|gif)(\?|$)/i.test(v))) return v.replace(/^http:\/\//, 'https://');
    } else if (v && typeof v === 'object') {
      const r = resimTara(v, derin + 1, resimAlani); if (r) return r;
    }
  }
  return '';
}

function hediyeNormalle(ham) {
  let liste = ham;
  if (liste && !Array.isArray(liste)) {
    liste = liste.gifts || (liste.data && (liste.data.gifts || liste.data)) || liste.availableGifts || Object.values(liste);
  }
  if (!Array.isArray(liste)) return [];
  const harita = {};
  liste.forEach((g) => {
    if (!g || typeof g !== 'object') return;
    const ad = String(g.name || g.giftName || '').trim();
    if (!ad) return;
    const jeton = Number(g.diamond_count !== undefined ? g.diamond_count : (g.diamondCount !== undefined ? g.diamondCount : g.diamond)) || 0;
    const anahtar = ad.toLowerCase();
    if (!harita[anahtar]) harita[anahtar] = { ad, resim: resimAdresi(g), jeton };
  });
  return Object.values(harita);
}

async function hediyeleriGetir() {
  let liste = [];
  try {
    const c = new Baglanti('tiktok', { processInitialData: false, fetchRoomInfoOnConnect: false });
    let ham = null;
    if (typeof c.fetchAvailableGifts === 'function') ham = await c.fetchAvailableGifts();
    else if (typeof c.getAvailableGifts === 'function') ham = await c.getAvailableGifts();
    if (!ham && c.availableGifts) ham = c.availableGifts;
    liste = hediyeNormalle(ham);
  } catch (e) {
    console.log('Hediye listesi (kütüphane) alınamadı:', e && e.message ? e.message : e);
  }
  if (!liste.length) {
    try {
      const kontrol = new AbortController();
      const zaman = setTimeout(() => kontrol.abort(), 8000);
      const r = await fetch('https://webcast.tiktok.com/webcast/gift/list/?aid=1988&app_language=en&device_platform=web_pc&browser_language=en', {
        signal: kontrol.signal,
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36' }
      });
      clearTimeout(zaman);
      liste = hediyeNormalle(await r.json());
    } catch (e) {
      console.log('Hediye listesi (doğrudan) alınamadı:', e && e.message ? e.message : e);
    }
  }
  if (liste.length) { hediyeListesi = liste; hediyeZaman = Date.now(); }
  return liste.length;
}

function hediyeKatalogu() {
  const harita = {};
  hediyeListesi.forEach((h) => { harita[h.ad.toLowerCase()] = Object.assign({}, h); });
  Object.keys(bilinenHediyeler).forEach((k) => {
    const h = bilinenHediyeler[k];
    if (!harita[k]) harita[k] = Object.assign({}, h);
    else if (!harita[k].resim && h.resim) harita[k].resim = h.resim;
  });
  if (!Object.keys(harita).length) {
    HAZIR_HEDIYELER.forEach((ad) => { harita[ad.toLowerCase()] = { ad, resim: '', jeton: 0 }; });
  }
  return Object.values(harita).sort((a, b) => (a.jeton - b.jeton) || a.ad.localeCompare(b.ad));
}

const sonOlaylar = {};   // token -> son gelen ham olaylar (kontrol sayfası için)
function sade(x, derinlik) {
  if (x === null || x === undefined) return x;
  if (typeof x === 'bigint') return x.toString();
  if (typeof x === 'string') return x.length > 140 ? x.slice(0, 140) + '…' : x;
  if (typeof x !== 'object') return x;
  if (derinlik > 4) return '[…]';
  if (Array.isArray(x)) return x.slice(0, 3).map((e) => sade(e, derinlik + 1));
  const o = {};
  Object.keys(x).slice(0, 40).forEach((k) => { o[k] = sade(x[k], derinlik + 1); });
  return o;
}
function kaydet(token, tip, ham) {
  try {
    const l = (sonOlaylar[token] = sonOlaylar[token] || []);
    l.push({ tip, zaman: new Date().toISOString(), veri: sade(ham, 0) });
    if (l.length > 40) l.shift();
  } catch (e) { /* kayıt tutulamazsa sayımı bozma */ }
}

// Hediye sayımı kontrolü: son kararları /api/olaylar sayfasında gösterir
function tani(token, tip, veri, grup, adet, yeni) {
  try {
    const l = (sonOlaylar[token] = sonOlaylar[token] || []);
    l.push({ tip: 'hesap-' + tip, zaman: new Date().toISOString(), kim: veri.nickname, hediye: veri.giftName,
      jetonBirim: veri.diamondCount, tekrar: veri.repeatCount, bitis: veri.repeatEnd, tur: veri.giftType, grup: grup.slice(-8),
      sayilanAdet: adet, yeniSeri: yeni });
    if (l.length > 40) l.shift();
  } catch (e) { /* kontrol kaydı sayımı bozmasın */ }
}

function ilkDolu() {
  for (const x of arguments) {
    if (x !== undefined && x !== null && x !== '' && x !== 0 && x !== '0') return x;
  }
  return '';
}

function resimBul(u, v) {
  const adaylar = [
    v.profilePictureUrl,
    u.profilePictureUrl,
    u.profilePicture && u.profilePicture.url,
    u.profilePicture && u.profilePicture.urls,
    u.avatarThumb && u.avatarThumb.urlList,
    u.avatarThumb && u.avatarThumb.urls,
    u.avatarMedium && u.avatarMedium.urlList,
    u.avatarMedium && u.avatarMedium.urls,
    u.avatarLarger && u.avatarLarger.urlList,
    u.avatarLarger && u.avatarLarger.urls,
    u.avatar && u.avatar.urls
  ];
  for (let a of adaylar) {
    if (Array.isArray(a)) a = a.find((x) => typeof x === 'string' && x);
    if (typeof a === 'string' && a) return a.replace(/^http:\/\//, 'https://');
  }
  return '';
}

function duzlestir(v) {
  v = v || {};
  const u = v.user || {};
  const g = v.giftDetails || v.gift || {};
  const kimlik = String(ilkDolu(v.userId, u.userId, u.id, v.uniqueId, u.uniqueId, v.nickname, u.nickname, 'bilinmiyor'));
  const ad = String(ilkDolu(v.nickname, u.nickname, v.uniqueId, u.uniqueId, 'Misafir'));
  return {
    kimlik,
    uniqueId: String(ilkDolu(v.uniqueId, u.uniqueId, kimlik)),
    nickname: ad,
    profilePictureUrl: resimBul(u, v),
    giftName: String(ilkDolu(v.giftName, g.giftName, g.name, g.describe, '')),
    diamondCount: Number(ilkDolu(v.diamondCount, g.diamondCount, g.diamond_count, 0)) || 0,
    giftType: v.giftType !== undefined ? v.giftType : g.giftType,
    repeatCount: Number(v.repeatCount || 1) || 1,
    repeatEnd: v.repeatEnd,
    likeCount: Number(ilkDolu(v.likeCount, v.count, 0)) || 0
  };
}

function yayinaBaglanIc(kullanici, kopruMu) {
  const token = kullanici.token;
  if (kullanici.engelli || !aboneAktifMi(kullanici) || baglantilar[token]) return;
  if (!kopruMu && (!kullanici.tiktok_username || kopruAktifMi(token))) return;

  sayaclar[token] = sayaclar[token] || { jeton: {}, begeni: {} };
  let iptal = false;
  const kAdi = String(kullanici.tiktok_username).replace(/[@\s]/g, '').toLowerCase();
  let canli;
  if (kopruMu) {
    canli = new (require('events'))();
    canli.disconnect = () => {};
    canli.kopru = true;
  } else {
    canli = new Baglanti(kAdi, {
      processInitialData: false,
      fetchRoomInfoOnConnect: true
    });
  }
  baglantilar[token] = canli;

  durumlar[token] = { durum: 'baglaniyor', mesaj: '' };
  const zamanAsimi = new Promise((_, red) =>
    setTimeout(() => red(new Error('Zaman aşımı: TikTok 45 saniyede yanıt vermedi.')), 45000));
  Promise.race([kopruMu ? Promise.resolve() : canli.connect(), zamanAsimi])
    .then(() => {
      if (iptal) { try { canli.disconnect(); } catch (e) {} return; }
      durumlar[token] = { durum: 'bagli', mesaj: '' };
    })
    .catch((err) => {
      const mesaj = String((err && err.message) || err);
      console.log('TikTok baglanti hatasi (' + kullanici.tiktok_username + '): ' + mesaj);
      if (err && err.stack) console.log(err.stack);
      let anlasilir = mesaj;
      if (/DEVICE_BLOCKED/i.test(mesaj)) anlasilir = 'TikTok bu sunucuyu engelledi (normal). Bilgisayarındaki köprü programını (BASLAT.bat) çalıştır; pencerede BAĞLANDI yazınca burası da bağlanır.';
      else if (/offline|not live|isn't live|LIVE_NOT|UserOffline/i.test(mesaj)) anlasilir = 'Bu kullanıcı şu an canlı yayında değil. Yayını aç, sonra Bağlan\'a bas. (' + mesaj + ')';
      else if (/not found|user_not_found|10\d\d/i.test(mesaj) && /user/i.test(mesaj)) anlasilir = 'TikTok kullanıcı adı bulunamadı, yazımı kontrol et. (' + mesaj + ')';
      else if (/403|429|blocked|sign|captcha|Zaman/i.test(mesaj)) anlasilir = 'TikTok sunucu bağlantısını engelledi veya yanıt vermedi. 30 sn sonra otomatik tekrar denenecek. (' + mesaj + ')';
      durumlar[token] = { durum: 'hata', mesaj: anlasilir };
      const tekrarla = !/canlı yayında değil|bulunamadı/.test(anlasilir);
      if (tekrarla) {
        const k2 = kullanici;
        setTimeout(() => {
          const g = db.prepare('SELECT * FROM users WHERE id = ?').get(k2.id);
          if (g && g.tiktok_username && !g.engelli && !baglantilar[g.token]) yayinaBaglan(g);
        }, 30000);
      }
      iptal = true;
      try { canli.removeAllListeners(); } catch (e) {}
      try { canli.disconnect(); } catch (e) {}
      delete baglantilar[token];
    });
  canli.on('streamEnd', () => { if (!iptal) yayinSifirla(token); });
  canli.on('error', (e) => console.log('TikTok olay hatasi:', e && e.message ? e.message : e));

  const seriler = {};        // kişi+hediye -> { grup, son, bitti, zaman }
  const imzalar = {};
  const sonVideo = {};
  const gorulenler = [];     // aynı olayın iki kez gelmesine karşı
  canli.on('gift', (ham) => {
    if (iptal) return;
    kaydet(token, 'gift', ham);

    // Aynı mesaj ikinci kez gelirse sayma (kimlik ve içerik imzasıyla)
    const ham0 = duzlestir(ham);
    const hamMid = ham.msgId || (ham.common && ham.common.msgId) || '';
    const mid = hamMid ? (typeof hamMid === 'object' ? JSON.stringify(hamMid) : String(hamMid)) : '';
    const imza = [ham0.kimlik, ham0.giftName, String(ham.groupId || ''), ham0.repeatCount, ham0.repeatEnd ? 1 : 0].join('|');
    const t0 = Date.now();
    if (mid && gorulenler.indexOf('m' + mid) !== -1) return;
    if (imzalar[imza] && t0 - imzalar[imza] < 1500) return;
    if (mid) { gorulenler.push('m' + mid); if (gorulenler.length > 300) gorulenler.shift(); }
    imzalar[imza] = t0;

    const veri = duzlestir(ham);
    if (veri.giftName) {
      const gk = veri.giftName.toLowerCase();
      const gd = ham.giftDetails || ham.extendedGiftInfo || {};
      if (!bilinenHediyeler[gk] || !bilinenHediyeler[gk].resim) {
        bilinenHediyeler[gk] = { ad: veri.giftName, resim: resimAdresi(gd) || resimAdresi(ham), jeton: veri.diamondCount };
      }
    }
    const anahtar = veri.kimlik + '|' + veri.giftName.toLowerCase();
    const grup = String(ham.groupId || '');
    const simdi = Date.now();
    const bitti = !!veri.repeatEnd;

    // Aynı seriyi ayır: grup numarası değiştiyse, seri bittiyse ya da 3 saniyeden uzun ara olduysa yeni hediyedir
    let d = seriler[anahtar];
    let yeni = false;
    // Seri bitiş olayı (repeatEnd) çoğu zaman ilk olaydan 3-5 saniye sonra gelir ve aynı sayıyı taşır.
    // Bu, YENİ bir hediye değil, aynı serinin kapanışıdır; tekrar sayılmamalı.
    // Açık bir seri varken gelen bitiş olayı, grup numarası farklı görünse bile o serinin kapanışıdır
    if (d && !d.bitti && bitti && veri.repeatCount <= d.son && simdi - d.zaman < 60000) {
      d.bitti = true; d.zaman = simdi;
      tani(token, 'kapanis', veri, grup, 0, false);
      return;
    }
    if (!d || d.bitti || (grup && d.grup !== grup) || (!bitti && simdi - d.zaman > 3000 && veri.repeatCount <= d.son)) {
      d = seriler[anahtar] = { grup, son: 0, bitti: false, zaman: simdi };
      yeni = true;
    }
    // Yalnızca artış sayılır: başlama ve bitiş olayları aynı jetonu iki kez eklemez
    const adet = veri.repeatCount > d.son ? veri.repeatCount - d.son : 0;
    d.son = Math.max(d.son, veri.repeatCount);
    d.zaman = simdi;
    if (bitti) d.bitti = true;
    const jeton = adet * veri.diamondCount;
    tani(token, 'sayim', veri, grup, adet, yeni);

    if (jeton > 0) {
      const gk2 = (veri.giftName || '').toLowerCase();
      const bh = bilinenHediyeler[gk2];
      const kat = hediyeListesi.find((h) => h.ad && h.ad.toLowerCase() === gk2);
      const hres = (bh && bh.resim) || (kat && kat.resim) || resimAdresi(ham.giftDetails || ham.extendedGiftInfo || {}) || resimAdresi(ham);
      if (!hres && !bilinenHediyeler[gk2 + '#log']) {
        bilinenHediyeler[gk2 + '#log'] = { ad: '', resim: '', jeton: 0 };
        console.log('hediye resmi bulunamadi:', veri.giftName, 'alanlar=', Object.keys(ham).join(','), 'giftDetails=', Object.keys(ham.giftDetails || {}).join(','));
      }
      const anim = animAdresi(ham);
      if (!bilinenHediyeler[gk2 + '#anim']) {
        bilinenHediyeler[gk2 + '#anim'] = { ad: '', resim: '', jeton: 0 };
        console.log('hediye animasyonu [' + (veri.giftName || '?') + ']:', anim.url || 'YOK', '| zip:', anim.zip || '-', '| videolar:', JSON.stringify(anim.videolar || []).slice(0, 1500), '| adresler:', anim.liste.slice(0, 12).map((x) => x.yol + '=' + x.url.slice(0, 160)).join(' ; '));
      }
      // Paket (.zip) varsa onun içindeki video tercih edilir: tarayıcıda sorunsuz oynar ve kendi sunucumuzdan gelir
      if (anim.zip) {
        const hz = animSonuc[anim.zip];
        if (hz && hz !== 'bekliyor') { anim.url = hz.url; anim.tur = hz.tur; }
        else if (hz === undefined) {
          animPaketiHazirla(anim.zip, veri.giftName, (sonuc) => {
            const m = enBuyukler[token];
            if (m && m.hediye === (veri.giftName || '')) { m.anim = sonuc.url; m.animTur = sonuc.tur; io.to(token).emit('en-buyuk', m); }
          });
        }
      }
      enBuyukGuncelle(token, veri, Number(veri.diamondCount) || 0, hres, anim);
      io.to(token).emit('fisek', { ad: veri.nickname, kullanici: veri.uniqueId || '', resim: veri.profilePictureUrl || '', hediye: veri.giftName || '', hediyeResim: hres || '', adet: Math.max(1, adet) });
      db.prepare(
        'INSERT INTO hediye_kayit (user_id, gonderen, resim, hediye, jeton) VALUES (?, ?, ?, ?, ?)'
      ).run(kullanici.id, veri.nickname, veri.profilePictureUrl || '', veri.giftName || '', jeton);

      const sy = sayaclar[token].jeton;
      const id = veri.kimlik;
      if (!sy[id]) sy[id] = { id, ad: veri.nickname, resim: veri.profilePictureUrl, toplam: 0 };
      if (veri.profilePictureUrl) sy[id].resim = veri.profilePictureUrl;
      sy[id].toplam += jeton;
      io.to(token).emit('jeton-liste', enIyiler(sy, 5));
    }

    // Video: her hediye veya seri için yalnızca ilk olayda, bir kez oynar
    if (!yeni) return;
    izleyiciVideosu(ham, 'hediye');
    const hediyeAdi = (veri.giftName || '').toLowerCase();
    const adaylar = db.prepare(
      'SELECT id, file_name, format FROM gift_videos WHERE user_id = ? AND gift_name = ?'
    ).all(kullanici.id, hediyeAdi);
    // Aynı hediye için birden çok video varsa rastgele biri seçilir, art arda aynısı gelmez
    let video = null;
    let kural = hediyeAdi;
    let havuzAday = adaylar;
    // Bu hediye için özel video yoksa, jeton değerine uygun kuralı ara ("jeton:100" = 100 ve üzeri tek hediye)
    if (!havuzAday.length) {
      const deger = Number(veri.diamondCount || 0) * Math.max(1, Number(veri.repeatCount || 1));
      const kurallar = db.prepare("SELECT DISTINCT gift_name FROM gift_videos WHERE user_id = ? AND gift_name LIKE 'jeton:%'").all(kullanici.id)
        .map((r) => ({ ad: r.gift_name, esik: Number(r.gift_name.slice(6)) }))
        .filter((r) => r.esik > 0 && r.esik <= deger)
        .sort((a, b) => b.esik - a.esik);
      if (kurallar.length) {
        kural = kurallar[0].ad;
        havuzAday = db.prepare('SELECT id, file_name, format FROM gift_videos WHERE user_id = ? AND gift_name = ?').all(kullanici.id, kural);
      }
    }
    if (havuzAday.length) {
      const sonKey = kural;
      const adaylar = havuzAday;
      let havuz = adaylar.length > 1 ? adaylar.filter((a) => a.id !== sonVideo[sonKey]) : adaylar;
      video = havuz[Math.floor(Math.random() * havuz.length)];
      sonVideo[sonKey] = video.id;
    }
    if (video) {
      io.to(token).emit('video-oynat', {
        dosya: '/uploads/' + video.file_name,
        bicim: video.format,
        gonderen: veri.nickname,
        kullanici: veri.uniqueId || '',
        resim: veri.profilePictureUrl || '',
        hediye: veri.giftName
      });
    }
  });

  // Aynı kişi için aynı yayında bir tetik yalnızca bir kez oynar
  const oynadi = new Set();
  function izleyiciVideosu(ham, tetik) {
    const v = duzlestir(ham);
    const ad = String(v.uniqueId || '').toLowerCase();
    if (!ad) return;
    const anahtar = tetik + ':' + ad;
    if (tetik !== 'hediye' && oynadi.has(anahtar)) return;
    const kayit = db.prepare(
      'SELECT file_name, format FROM izleyici_videolar WHERE user_id = ? AND izleyici = ? AND tetik = ?'
    ).get(kullanici.id, ad, tetik);
    if (!kayit) return;
    oynadi.add(anahtar);
    io.to(token).emit('video-oynat', {
      dosya: '/uploads/' + kayit.file_name,
      bicim: kayit.format,
      gonderen: v.nickname,
      kullanici: v.uniqueId || '',
      resim: v.profilePictureUrl || '',
      hediye: ''
    });
  }
  canli.on('member', (ham) => { if (!iptal) izleyiciVideosu(ham, 'giris'); });
  canli.on('chat', (ham) => {
    if (iptal) return;
    kaydet(token, 'chat', ham);
    try { ttsYorum(ham, kullanici, token); } catch (e) { console.log('tts hatasi', e.message); }
    izleyiciVideosu(ham, 'yorum');
  });

  canli.on('like', (ham) => {
    if (iptal) return;
    kaydet(token, 'like', ham);
    const veri = duzlestir(ham);
    const s = sayaclar[token].begeni;
    const id = veri.kimlik;
    if (!s[id]) s[id] = { id, ad: veri.nickname, resim: veri.profilePictureUrl, toplam: 0 };
    if (veri.profilePictureUrl) s[id].resim = veri.profilePictureUrl;
    s[id].toplam += veri.likeCount;
    io.to(token).emit('begeni-liste', enIyiler(s, 5));
  });

  canli.on('disconnected', () => {
    if (iptal) return;
    durumlar[token] = { durum: 'hata', mesaj: 'Yayın bağlantısı koptu. Yayın bittiyse normaldir; açıksa 20 sn sonra yeniden denenir.' };
    delete baglantilar[token];
    setTimeout(() => {
      const g = db.prepare('SELECT * FROM users WHERE id = ?').get(kullanici.id);
      if (g && g.tiktok_username && !g.engelli && !baglantilar[g.token]) yayinaBaglan(g);
    }, 20000);
  });
}

// Bağlantı kurulurken oluşan her hata yakalanır, panele yazılır ve kayda geçer
function yayinaBaglan(kullanici) {
  try {
    yayinaBaglanIc(kullanici);
  } catch (err) {
    console.log('TikTok baglanti kurulamadi:', err && err.stack ? err.stack : err);
    const token = kullanici && kullanici.token;
    if (token) {
      durumlar[token] = { durum: 'hata', mesaj: String((err && err.message) || err) };
      delete baglantilar[token];
    }
  }
}

// Köprü: yayın bağlantısı kullanıcının kendi bilgisayarından kurulur, olaylar buraya gelir
app.post('/api/kopru', express.json({ limit: '5mb' }), (req, res) => {
  const { token, olaylar } = req.body || {};
  if (typeof token !== 'string') return res.status(400).json({ hata: 'token yok' });
  const k = db.prepare('SELECT * FROM users WHERE token = ?').get(token);
  if (!k || k.engelli) return res.status(403).json({ hata: 'geçersiz token' });
  if (!aboneAktifMi(k)) return res.status(402).json({ hata: 'Deneme süresi bitti, abonelik gerekli.' });
  kopruSon[token] = Date.now();
  let c = baglantilar[token];
  if (c && !c.kopru) {
    try { c.removeAllListeners(); } catch (e) {}
    try { c.disconnect(); } catch (e) {}
    delete baglantilar[token];
    c = null;
  }
  if (!c) { yayinaBaglanIc(k, true); c = baglantilar[token]; }
  if (!c) return res.status(500).json({ hata: 'kurulamadı' });
  durumlar[token] = { durum: 'bagli', mesaj: 'Bilgisayar köprüsü üzerinden bağlı.' };
  (Array.isArray(olaylar) ? olaylar : []).forEach((o) => {
    if (o && ['gift', 'like', 'member', 'chat', 'streamEnd'].includes(o.olay)) {
      try { c.emit(o.olay, o.veri); } catch (e) { console.log('kopru olay hatasi', e.message); }
    }
  });
  res.json({ tamam: true });
});

function herkesiBaglat() {
  db.prepare('SELECT * FROM users WHERE tiktok_username IS NOT NULL AND engelli = 0').all()
    .forEach(yayinaBaglan);
}

app.post('/api/baglan', girisGerekli, (req, res) => {
  const k = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.userId);
  if (!k) return res.status(401).json({ hata: 'Hesap bulunamadı, tekrar giriş yap.' });
  if (baglantilar[k.token]) {
    try { baglantilar[k.token].removeAllListeners(); } catch (e) {}
    try { baglantilar[k.token].disconnect(); } catch (e) {}
    delete baglantilar[k.token];
  }
  yayinaBaglan(k);
  res.json({ tamam: true });
});

app.post('/api/enbuyuk-sifirla', girisGerekli, (req, res) => {
  const k = db.prepare('SELECT token FROM users WHERE id = ?').get(req.session.userId);
  delete enBuyukler[k.token];
  io.to(k.token).emit('en-buyuk', null);
  res.json({ tamam: true });
});

app.post('/api/begeni-sifirla', girisGerekli, (req, res) => {
  const k = db.prepare('SELECT token FROM users WHERE id = ?').get(req.session.userId);
  sayaclar[k.token] = sayaclar[k.token] || { jeton: {}, begeni: {} };
  sayaclar[k.token].begeni = {};
  io.to(k.token).emit('begeni-liste', []);
  res.json({ tamam: true });
});

app.post('/api/sayac-sifirla', girisGerekli, (req, res) => {
  const k = db.prepare('SELECT token FROM users WHERE id = ?').get(req.session.userId);
  sayaclar[k.token] = { jeton: {}, begeni: {} };
  delete enBuyukler[k.token];
  io.to(k.token).emit('en-buyuk', null);
  io.to(k.token).emit('jeton-liste', []);
  io.to(k.token).emit('begeni-liste', []);
  res.json({ tamam: true });
});

app.get('/api/hediyeler', girisGerekli, async (req, res) => {
  try {
    const eski = !hediyeListesi.length || Date.now() - hediyeZaman > 6 * 3600 * 1000;
    if (eski && Date.now() - hediyeSonDeneme > 60 * 1000) {
      hediyeSonDeneme = Date.now();
      hediyeYukleniyor = hediyeYukleniyor || hediyeleriGetir().finally(() => { hediyeYukleniyor = null; });
    }
    if (hediyeYukleniyor) await Promise.race([hediyeYukleniyor, new Promise((r) => setTimeout(r, 12000))]);
  } catch (e) { /* liste alınamazsa eldeki ile devam */ }
  res.json({
    liste: hediyeKatalogu(),
    kaynak: hediyeListesi.length ? 'tiktok' : (Object.keys(bilinenHediyeler).length ? 'yayin' : 'hazir')
  });
});

app.get('/api/olaylar', girisGerekli, (req, res) => {
  const k = db.prepare('SELECT token FROM users WHERE id = ?').get(req.session.userId);
  const s = sayaclar[k.token] || { jeton: {}, begeni: {} };
  res.set('Content-Type', 'application/json; charset=utf-8');
  res.send(JSON.stringify({
    durum: durumlar[k.token] || null,
    jetonSiralama: enIyiler(s.jeton, 10),
    begeniSiralama: enIyiler(s.begeni, 10),
    sonOlaylar: sonOlaylar[k.token] || []
  }, null, 2));
});

app.get('/api/durum', girisGerekli, (req, res) => {
  const k = db.prepare('SELECT token FROM users WHERE id = ?').get(req.session.userId);
  res.json(durumlar[k.token] || { durum: 'yok', mesaj: '' });
});

// ---------- Jeton sırası görünümü (renk, şekil, efekt) ----------
const RENKLER = ['karisik', 'turkuaz', 'pembe', 'yesil', 'turuncu', 'mor', 'altin'];
const SEKILLER = ['daire', 'kare'];
const EFEKTLER = ['sabit', 'nefes', 'yanip', 'gokkusagi'];
const STILLER = ['klasik', 'ates', 'cerceve', 'buz'];

app.get('/api/gorunum/:token', (req, res) => {
  const k = db.prepare(
    'SELECT jeton_renk AS renk, jeton_sekil AS sekil, jeton_efekt AS efekt, jeton_stil AS stil FROM users WHERE token = ?'
  ).get(req.params.token);
  res.json(k || { renk: 'karisik', sekil: 'daire', efekt: 'nefes', stil: 'klasik' });
});

app.post('/api/gorunum', girisGerekli, (req, res) => {
  const { renk, sekil, efekt } = req.body;
  if (!RENKLER.includes(renk) || !SEKILLER.includes(sekil) || !EFEKTLER.includes(efekt)) {
    return res.status(400).json({ hata: 'Geçersiz seçim.' });
  }
  const stil = STILLER.includes(req.body.stil) ? req.body.stil : 'klasik';
  db.prepare('UPDATE users SET jeton_renk = ?, jeton_sekil = ?, jeton_efekt = ?, jeton_stil = ? WHERE id = ?')
    .run(renk, sekil, efekt, stil, req.session.userId);
  const k = db.prepare('SELECT token FROM users WHERE id = ?').get(req.session.userId);
  io.to(k.token).emit('gorunum', { renk, sekil, efekt, stil });
  res.json({ tamam: true });
});

// ---------- TTS sohbet (Azerbaycanca erkek / kız sesi) ----------
let MsEdgeTTS = null, TTS_FORMAT = null;
try { const m = require('msedge-tts'); MsEdgeTTS = m.MsEdgeTTS; TTS_FORMAT = m.OUTPUT_FORMAT; } catch (e) { console.log('msedge-tts yok, tarayıcı sesi kullanılacak'); }

function ozelUyeMi(ham) {
  const u = (ham && ham.user) || {};
  if (ham.isSubscriber || ham.isSuperFan || ham.isModerator || u.isSubscriber || u.isSuperFan || u.isModerator) return true;
  let b = '';
  try { b = JSON.stringify([ham.userBadges, ham.badges, u.badges, u.userBadges, u.badgeList, u.badge]).toLowerCase(); } catch (e) { /* yoksay */ }
  return /subscri|super|fan|abone|moderator|moderat|mod_/.test(b);
}

// İsim karşılaştırması: büyük/küçük harf, aksan, boşluk, emoji ve işaretler yok sayılır
function adTemizle(x) {
  return String(x || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/ı/g, 'i').replace(/[^\p{L}\p{N}]/gu, '');
}
function ttsKisiBul(userId, v) {
  const liste = db.prepare('SELECT izleyici, ses FROM tts_kisi WHERE user_id = ?').all(userId);
  if (!liste.length) return null;
  const uid = adTemizle(v.uniqueId), nick = adTemizle(v.nickname);
  for (const k of liste) {
    const a = adTemizle(k.izleyici);
    if (a && (a === uid || a === nick)) return k;
  }
  // Görünen ad emoji veya süs içeriyorsa: yazılan ad görünen adın içinde geçiyorsa (en az 4 harf) eşleşir
  for (const k of liste) {
    const a = adTemizle(k.izleyici);
    if (a.length >= 4 && nick.includes(a)) return k;
  }
  return null;
}

function ttsYorum(ham, kullanici, token) {
  const ham0 = ham || {};
  let metin = String(ilkDolu(ham0.comment, ham0.text, ham0.content, ham0.message, '')).trim();
  if (metin.charAt(0) !== '.') return;
  metin = metin.replace(/^\.+\s*/, '');
  const g = db.prepare('SELECT tts_ses, tts_kosul, tts_hiz, tiktok_username FROM users WHERE id = ?').get(kullanici.id) || {};
  const v = duzlestir(ham0);
  const sahip = g.tiktok_username && v.uniqueId.toLowerCase() === String(g.tiktok_username).replace(/[@\s]/g, '').toLowerCase();
  const kisi = ttsKisiBul(kullanici.id, v);
  console.log('tts yorum: kullanici=' + v.uniqueId + ' ad=' + v.nickname + ' kisiSesi=' + (kisi ? kisi.ses : '-') + ' moderator/abone=' + ozelUyeMi(ham0));
  if (!(sahip || kisi || g.tts_kosul === 'herkes' || ozelUyeMi(ham0))) return;
  let ses = kisi ? (kisi.ses === 'kadin' ? 'kadin' : 'erkek') : (g.tts_ses === 'kadin' ? 'kadin' : 'erkek');
  const m = metin.match(/^([ekEK])\s+(.+)$/);
  // Listede seçilen kişinin sesi her zaman önceliklidir (moderatör de olsa); .e/.k yalnızca listede olmayanlar için
  if (m) { if (!kisi) ses = m[1].toLowerCase() === 'k' ? 'kadin' : 'erkek'; metin = m[2]; }
  metin = metin.trim().slice(0, 220);
  if (!metin) return;
  io.to(token).emit('tts', { ad: v.nickname, metin, ses, hiz: Number(g.tts_hiz) || 1 });
}

async function edgeSes(ses, metin) {
  if (!MsEdgeTTS) throw new Error('ses motoru yok');
  const tts = new MsEdgeTTS();
  await tts.setMetadata(ses === 'kadin' ? 'az-AZ-BanuNeural' : 'az-AZ-BabekNeural', TTS_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
  const r = tts.toStream(metin);
  const akis = r && r.audioStream ? r.audioStream : r;
  return await new Promise((ok, hata) => {
    const parca = [];
    const zaman = setTimeout(() => hata(new Error('zaman aşımı')), 15000);
    akis.on('data', (d) => parca.push(d));
    akis.on('end', () => { clearTimeout(zaman); ok(Buffer.concat(parca)); });
    akis.on('error', (e) => { clearTimeout(zaman); hata(e); });
    akis.on('close', () => { clearTimeout(zaman); if (parca.length) ok(Buffer.concat(parca)); });
  });
}

const ttsSon = {};
const ttsOnbellek = new Map();
app.get('/api/tts', async (req, res) => {
  const token = String(req.query.token || '');
  const k = db.prepare('SELECT id, engelli FROM users WHERE token = ?').get(token);
  if (!k || k.engelli) return res.status(403).end();
  const metin = String(req.query.m || '').trim().slice(0, 220);
  const ses = req.query.ses === 'kadin' ? 'kadin' : 'erkek';
  if (!metin) return res.status(400).end();
  const anahtar = ses + '|' + metin;
  try {
    let ses_ = ttsOnbellek.get(anahtar);
    if (!ses_) {
      if (Date.now() - (ttsSon[token] || 0) < 400) return res.status(429).end();
      ttsSon[token] = Date.now();
      ses_ = await edgeSes(ses, metin);
      if (!ses_.length) throw new Error('boş ses');
      ttsOnbellek.set(anahtar, ses_);
      if (ttsOnbellek.size > 60) ttsOnbellek.delete(ttsOnbellek.keys().next().value);
    }
    res.set('Content-Type', 'audio/mpeg');
    res.set('Cache-Control', 'no-store');
    res.send(ses_);
  } catch (e) {
    console.log('tts ses uretilemedi:', e.message);
    res.status(503).end();
  }
});

app.get('/api/tts-ayar', girisGerekli, (req, res) => {
  const g = db.prepare('SELECT tts_ses AS ses, tts_kosul AS kosul, tts_hiz AS hiz FROM users WHERE id = ?').get(req.session.userId);
  res.json({ ses: g.ses, kosul: g.kosul, hiz: Number(g.hiz) || 1, motor: !!MsEdgeTTS });
});
app.post('/api/tts-ayar', girisGerekli, (req, res) => {
  const ses = req.body.ses === 'kadin' ? 'kadin' : 'erkek';
  const kosul = req.body.kosul === 'herkes' ? 'herkes' : 'abone';
  let hiz = Number(req.body.hiz) || 1;
  hiz = Math.min(1.5, Math.max(0.7, hiz));
  db.prepare('UPDATE users SET tts_ses = ?, tts_kosul = ?, tts_hiz = ? WHERE id = ?').run(ses, kosul, String(hiz), req.session.userId);
  res.json({ tamam: true });
});
app.get('/api/tts-kisiler', girisGerekli, (req, res) => {
  res.json(db.prepare('SELECT id, izleyici, ses FROM tts_kisi WHERE user_id = ? ORDER BY id DESC').all(req.session.userId));
});
app.post('/api/tts-kisiler', girisGerekli, (req, res) => {
  const ad = String(req.body.izleyici || '').replace(/[@\s]/g, '').toLowerCase().slice(0, 60);
  if (!ad) return res.status(400).json({ hata: 'İsim yaz.' });
  const ses = req.body.ses === 'kadin' ? 'kadin' : 'erkek';
  db.prepare('INSERT INTO tts_kisi (user_id, izleyici, ses) VALUES (?, ?, ?) ON CONFLICT(user_id, izleyici) DO UPDATE SET ses = excluded.ses').run(req.session.userId, ad, ses);
  res.json({ tamam: true });
});
app.delete('/api/tts-kisiler/:id', girisGerekli, (req, res) => {
  db.prepare('DELETE FROM tts_kisi WHERE id = ? AND user_id = ?').run(Number(req.params.id), req.session.userId);
  res.json({ tamam: true });
});
app.post('/api/tts-dene', girisGerekli, (req, res) => {
  const k = db.prepare('SELECT token, tts_hiz FROM users WHERE id = ?').get(req.session.userId);
  const ses = req.body.ses === 'kadin' ? 'kadin' : 'erkek';
  const metin = ses === 'kadin' ? 'Salam, mən Banu. Yayına xoş gəldiniz!' : 'Salam, mən Babək. Yayına xoş gəldiniz!';
  io.to(k.token).emit('tts', { ad: 'Test', metin, ses, hiz: Number(k.tts_hiz) || 1 });
  res.json({ tamam: true });
});

// ---------- Beğeni sırası tasarımı ----------
const BEGENI_STILLER = ['klasik', 'kizil', 'buz', 're7', 'glad', 'pembe'];
app.get('/api/begeni-gorunum/:token', (req, res) => {
  const k = db.prepare(
    'SELECT begeni_stil AS stil, begeni_renk AS renk, begeni_sekil AS sekil, begeni_efekt AS efekt, begeni_logo AS logo FROM users WHERE token = ?'
  ).get(req.params.token);
  res.json(k || { stil: 'klasik', renk: 'karisik', sekil: 'daire', efekt: 'nefes' });
});
app.post('/api/begeni-gorunum', girisGerekli, (req, res) => {
  const stil = BEGENI_STILLER.includes(req.body.stil) ? req.body.stil : 'klasik';
  const renk = RENKLER.includes(req.body.renk) ? req.body.renk : 'karisik';
  const sekil = SEKILLER.includes(req.body.sekil) ? req.body.sekil : 'daire';
  const efekt = EFEKTLER.includes(req.body.efekt) ? req.body.efekt : 'nefes';
  const logo = String(req.body.logo || '').replace(/[<>&"']/g, '').trim().slice(0, 5);
  db.prepare('UPDATE users SET begeni_stil = ?, begeni_renk = ?, begeni_sekil = ?, begeni_efekt = ?, begeni_logo = ? WHERE id = ?')
    .run(stil, renk, sekil, efekt, logo, req.session.userId);
  const k = db.prepare('SELECT token FROM users WHERE id = ?').get(req.session.userId);
  io.to(k.token).emit('begeni-gorunum', { stil, renk, sekil, efekt, logo });
  res.json({ tamam: true });
});

// ---------- Admin ----------
function adminAta() {
  const ad = process.env.ADMIN_KULLANICI;
  if (ad) db.prepare('UPDATE users SET is_admin = 1 WHERE username = ?').run(ad);
}

function adminGerekli(req, res, next) {
  if (!req.session.userId) return res.status(401).json({ hata: 'Giriş yapmalısın.' });
  const k = db.prepare('SELECT is_admin FROM users WHERE id = ?').get(req.session.userId);
  if (!k || !k.is_admin) return res.status(403).json({ hata: 'Yetkin yok.' });
  next();
}

const SURUM = '2026-12-13-efekt5';
// Admin: sunucu bilgisi (hangi sürüm çalışıyor, veri nerede, kaç kullanıcı var)
app.get('/api/admin/bilgi', adminGerekli, (req, res) => {
  const sayi = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  const son = db.prepare('SELECT username, kayit_zaman FROM users ORDER BY id DESC LIMIT 3').all();
  res.json({
    surum: SURUM,
    kullaniciSayisi: sayi,
    sonKayitlar: son,
    veriKlasoru: process.env.DATA_DIR || '(ayarlı değil: geçici disk)',
    calismaDakika: Math.round(process.uptime() / 60),
    simdi: new Date().toISOString()
  });
});

app.get('/api/admin/kullanicilar', adminGerekli, (req, res) => {
  res.json(db.prepare(`
    SELECT u.id, u.username, u.tiktok_username, u.engelli, u.is_admin, u.kayit_zaman, u.abonelik_bitis,
      (SELECT COUNT(*) FROM gift_videos g WHERE g.user_id = u.id) AS video_sayisi,
      (SELECT COALESCE(SUM(jeton), 0) FROM hediye_kayit h WHERE h.user_id = u.id) AS toplam_jeton
    FROM users u ORDER BY u.id DESC
  `).all().map((u) => Object.assign(u, { abonelik: abonelikDurum(u) })));
});

// Admin: kullanıcıya gün ekle (gun negatifse veya 0 ise aboneliği kapat)
app.post('/api/admin/abonelik/:id', adminGerekli, (req, res) => {
  const hedef = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!hedef) return res.status(404).json({ hata: 'Bulunamadı.' });
  const gun = Math.max(0, Math.min(3650, Number(req.body.gun) || 0));
  const yeni = gun === 0 ? 0 : Math.max(Date.now(), hedef.abonelik_bitis || 0) + gun * GUN_MS;
  db.prepare('UPDATE users SET abonelik_bitis = ? WHERE id = ?').run(yeni, hedef.id);
  res.json({ tamam: true });
});

app.post('/api/admin/engel/:id', adminGerekli, (req, res) => {
  const hedef = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!hedef) return res.status(404).json({ hata: 'Bulunamadı.' });
  if (hedef.is_admin) return res.status(400).json({ hata: 'Admin engellenemez.' });
  const yeni = hedef.engelli ? 0 : 1;
  db.prepare('UPDATE users SET engelli = ? WHERE id = ?').run(yeni, hedef.id);
  if (yeni && baglantilar[hedef.token]) {
    baglantilar[hedef.token].disconnect();
    delete baglantilar[hedef.token];
  }
  res.json({ tamam: true, engelli: yeni });
});

app.delete('/api/admin/kullanici/:id', adminGerekli, (req, res) => {
  const hedef = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!hedef) return res.status(404).json({ hata: 'Bulunamadı.' });
  if (hedef.is_admin) return res.status(400).json({ hata: 'Admin silinemez.' });
  db.prepare('SELECT file_name FROM gift_videos WHERE user_id = ?').all(hedef.id)
    .forEach((v) => fs.unlink(path.join(UPLOAD_DIR, v.file_name), () => {}));
  db.prepare('DELETE FROM gift_videos WHERE user_id = ?').run(hedef.id);
  db.prepare('SELECT file_name FROM izleyici_videolar WHERE user_id = ?').all(hedef.id)
    .forEach((v) => fs.unlink(path.join(UPLOAD_DIR, v.file_name), () => {}));
  db.prepare('DELETE FROM izleyici_videolar WHERE user_id = ?').run(hedef.id);
  db.prepare('DELETE FROM hediye_kayit WHERE user_id = ?').run(hedef.id);
  db.prepare('DELETE FROM users WHERE id = ?').run(hedef.id);
  if (baglantilar[hedef.token]) {
    baglantilar[hedef.token].disconnect();
    delete baglantilar[hedef.token];
  }
  res.json({ tamam: true });
});

app.get('/api/admin/en-buyukler', adminGerekli, (req, res) => {
  res.json(db.prepare(`
    SELECT gonderen, MAX(resim) AS resim, SUM(jeton) AS toplam
    FROM hediye_kayit GROUP BY gonderen ORDER BY toplam DESC LIMIT 20
  `).all());
});

app.get('/admin', (req, res) => {
  if (!req.session.userId) return res.redirect('/');
  const k = db.prepare('SELECT is_admin FROM users WHERE id = ?').get(req.session.userId);
  if (!k || !k.is_admin) return res.status(403).send('Yetkin yok.');
  res.sendFile(path.join(__dirname, 'admin.html'));
});

// ---------- Sayfalar ----------
const sayfa = (ad) => (req, res) => res.sendFile(path.join(__dirname, ad));
const INDIR_ADRES = process.env.INDIR_ADRES || 'https://github.com/tikrare/Tikrare/releases/download/indir/Tikrare.exe';
const INDIR_DUGME = '<a href="' + INDIR_ADRES + '" style="position:fixed;top:12px;right:12px;z-index:9999;' +
  'background:linear-gradient(135deg,#7b2ff7,#00f0ff);color:#fff;font:700 15px Segoe UI,Arial,sans-serif;' +
  'padding:10px 18px;border-radius:12px;text-decoration:none;box-shadow:0 0 14px #00f0ff88">⬇ Programı indir</a>';
const dugmeliSayfa = (ad) => (req, res) => {
  fs.readFile(path.join(__dirname, ad), 'utf8', (e, h) => {
    if (e) return res.status(500).send('Sayfa bulunamadi');
    res.type('html').send(h.replace('</body>', INDIR_DUGME + '</body>'));
  });
};
app.get('/', dugmeliSayfa('login.html'));
app.get('/v/916/:token', sayfa('video916.html'));
app.get('/v/43/:token', sayfa('video43.html'));
app.get('/v/fisek/:token', sayfa('fisek.html'));
app.get('/v/kart/:token', sayfa('hediyekart.html'));
app.get('/siralama/jeton/:token', sayfa('jeton.html'));
app.get('/siralama/begeni/:token', sayfa('begeni.html'));
app.get('/siralama/enbuyuk/:token', sayfa('enbuyuk.html'));
app.get('/tts/:token', sayfa('tts.html'));
app.get('/api/video-liste/:token', (req, res) => {
  const k = db.prepare('SELECT id FROM users WHERE token = ?').get(req.params.token);
  if (!k) return res.json([]);
  const a = db.prepare('SELECT file_name, format FROM gift_videos WHERE user_id = ?').all(k.id);
  const b = db.prepare('SELECT file_name, format FROM izleyici_videolar WHERE user_id = ?').all(k.id);
  res.set('Cache-Control', 'no-store');
  res.json(a.concat(b).map((v) => ({ dosya: '/uploads/' + v.file_name, bicim: v.format })));
});
// TikTok efekt videolarını kendi adresimizden geçir (tarayıcı şeffaflığı çizebilsin diye aynı kaynaktan gelmeli)
const EFEKT_ALAN = /(^|\.)(tiktokcdn\.com|tiktokcdn-us\.com|tiktokcdn-eu\.com|ibyteimg\.com|byteimg\.com|ibytedtos\.com|tiktokv\.com|tiktokv\.us|muscdn\.com|bytecdn\.cn|akamaized\.net|tiktok\.com)$/i;
const efektOnbellek = new Map();   // adres -> { tip, veri } (son 40 efekt)
app.get('/efekt', async (req, res) => {
  let adres;
  try { adres = new URL(String(req.query.u || '')); } catch (e) { return res.status(400).end(); }
  // TikTok/ByteDance alanları ya da (IP olmayan) herhangi bir https adresi; yalnızca video/resim içerik kabul edilir
  if (adres.protocol !== 'https:' || /^[\d.:\[\]]+$/.test(adres.hostname) || /^(localhost|.*\.internal|.*\.local)$/i.test(adres.hostname)) return res.status(403).end();
  const anahtar = adres.toString();
  try {
    let k = efektOnbellek.get(anahtar);
    if (!k) {
      const r = await fetch(anahtar, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36', 'Referer': 'https://www.tiktok.com/' } });
      const tipKontrol = r.headers.get('content-type') || '';
      if (!r.ok || (tipKontrol && !/video|image|octet-stream|mp4/i.test(tipKontrol))) {
        console.log('efekt aktarilamadi:', adres.hostname, r.status, tipKontrol);
        return res.status(502).end();
      }
      const veri = Buffer.from(await r.arrayBuffer());
      if (veri.length > 40 * 1024 * 1024) return res.status(413).end();
      k = { tip: r.headers.get('content-type') || 'video/mp4', veri };
      efektOnbellek.set(anahtar, k);
      if (efektOnbellek.size > 40) efektOnbellek.delete(efektOnbellek.keys().next().value);
    }
    res.set('Content-Type', k.tip);
    res.set('Cache-Control', 'public, max-age=86400');
    res.send(k.veri);
  } catch (e) { console.log('efekt aktarma hatasi:', adres.hostname, e && e.message); res.status(502).end(); }
});

app.use('/uploads', express.static(UPLOAD_DIR, { maxAge: '30d', immutable: true }));
app.get('/panel.html', dugmeliSayfa('panel.html'));
app.get('/videolar', sayfa('videolar.html'));
app.get('/videolar.html', sayfa('videolar.html'));

const PORT = process.env.PORT || 3000;
try {
  console.log('Surum ' + SURUM + ' | veri klasoru: ' + (process.env.DATA_DIR || '(gecici)') + ' | kullanici sayisi: ' + db.prepare('SELECT COUNT(*) AS n FROM users').get().n);
} catch (e) { console.log('baslangic bilgisi alinamadi', e.message); }
sunucu.listen(PORT, () => {
  console.log('Site açıldı: http://localhost:' + PORT);
  adminAta();
  herkesiBaglat();
  hediyeSonDeneme = Date.now();
  hediyeleriGetir().catch(() => {});
});
