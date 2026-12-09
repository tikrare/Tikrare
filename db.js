const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

// Kalıcı disk takılırsa DATA_DIR ortam değişkeniyle o klasör kullanılır
const DATA_DIR = process.env.DATA_DIR || __dirname;
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new Database(path.join(DATA_DIR, 'data.db'));

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  tiktok_username TEXT,
  token TEXT UNIQUE NOT NULL
);
CREATE TABLE IF NOT EXISTS gift_videos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  gift_name TEXT NOT NULL,
  file_name TEXT NOT NULL,
  format TEXT NOT NULL DEFAULT '916'
);
CREATE TABLE IF NOT EXISTS hediye_kayit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  gonderen TEXT NOT NULL,
  resim TEXT,
  hediye TEXT NOT NULL,
  jeton INTEGER NOT NULL,
  zaman DATETIME DEFAULT CURRENT_TIMESTAMP
);
`);

function sutunEkle(tablo, sutun, tanim) {
  const var_mi = db.prepare('PRAGMA table_info(' + tablo + ')').all()
    .some((s) => s.name === sutun);
  if (!var_mi) db.exec('ALTER TABLE ' + tablo + ' ADD COLUMN ' + sutun + ' ' + tanim);
}
sutunEkle('users', 'is_admin', 'INTEGER NOT NULL DEFAULT 0');
sutunEkle('users', 'engelli', 'INTEGER NOT NULL DEFAULT 0');
sutunEkle('users', 'jeton_renk', "TEXT NOT NULL DEFAULT 'karisik'");
sutunEkle('users', 'jeton_sekil', "TEXT NOT NULL DEFAULT 'daire'");
sutunEkle('users', 'jeton_efekt', "TEXT NOT NULL DEFAULT 'nefes'");

module.exports = db;
