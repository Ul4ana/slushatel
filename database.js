/* =========================================================
   СЛОЙ БАЗЫ ДАННЫХ — Turso (облако, данные живут вечно)
   Если DATABASE_URL не задан — fallback на локальный sqlite.
   ========================================================= */
'use strict';

const crypto = require('crypto');

let db;
let mode = 'local';

if (process.env.DATABASE_URL && process.env.DATABASE_TOKEN) {
  try {
    const { createClient } = require('@libsql/client');
    const client = createClient({
      url: process.env.DATABASE_URL,
      authToken: process.env.DATABASE_TOKEN
    });

    // Адаптер: приводим API @libsql/client к привычному db.run/get/all с колбэками
    db = {
      run(sql, params = [], cb) {
        client.execute({ sql, args: params }).then((res) => {
          const ctx = { lastID: res.lastInsertRowid ? Number(res.lastInsertRowid) : 0, changes: res.rowsAffected };
          if (cb) cb.call(ctx, null);
        }).catch((err) => { if (cb) cb.call({}, err); });
      },
      get(sql, params = [], cb) {
        client.execute({ sql, args: params }).then((res) => {
          if (cb) cb(null, res.rows && res.rows[0] ? res.rows[0] : undefined);
        }).catch((err) => { if (cb) cb(err); });
      },
      all(sql, params = [], cb) {
        client.execute({ sql, args: params }).then((res) => {
          if (cb) cb(null, res.rows || []);
        }).catch((err) => { if (cb) cb(err, []); });
      }
    };
    mode = 'turso';
    console.log('[db] режим: Turso (облако) — данные сохраняются навсегда');
  } catch (e) {
    console.error('[db] Turso недоступен, переход на локальный sqlite:', e.message);
  }
}

if (!db) {
  const sqlite3 = require('sqlite3').verbose();
  const path = require('path');
  const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'database.sqlite');
  const raw = new sqlite3.Database(DB_PATH);
  db = {
    run(sql, params = [], cb) { raw.run(sql, params, cb); },
    get(sql, params = [], cb) { raw.get(sql, params, cb); },
    all(sql, params = [], cb) { raw.all(sql, params, cb); }
  };
  mode = 'local';
  console.log('[db] режим: локальный sqlite (ВНИМАНИЕ: данные сотрутся при деплое)');
}

const hashString = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

module.exports = { db, hashString, dbMode: mode };
