/* =========================================================
   «СЛУШАТЕЛЬ» — автономный сервер
   Почта: своя SMTP (Gmail/Mail.ru/Yandex) → Resend → Gmail API → Unisender → NotiSend
   ========================================================= */
'use strict';
try { require('dotenv').config(); } catch (e) {}

const fs = require('fs');
const path = require('path');
const tls = require('tls');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const cors = require('cors');

const ROOT = __dirname;
const BUILD = 'standalone-8-smtp';
const STARTED_AT = Date.now();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'supersecretkey_slushatel_2026';
const CODE_TTL = Math.max(3, Number(process.env.CODE_TTL_MINUTES || 15)) * 60 * 1000;
const RESEND_COOLDOWN = 60000;
const MAX_ATTEMPTS = 5;
const IS_PROD = process.env.NODE_ENV === 'production';

console.log('=== Слушатель · ' + BUILD + ' · Node ' + process.version + ' ===');
process.on('uncaughtException', (e) => console.error('[fatal]', (e && e.stack) || e));
process.on('unhandledRejection', (e) => console.error('[promise]', (e && e.stack) || e));

/* ---------- пароли ---------- */
let bcrypt = null;
try { bcrypt = require('bcrypt'); } catch (e) { console.warn('[auth] bcrypt нет → scrypt'); }
const scryptHash = (p) => { const s = crypto.randomBytes(16).toString('hex'); return 'scrypt$' + s + '$' + crypto.scryptSync(String(p), s, 64).toString('hex'); };
function scryptVerify(p, st) {
  const a = String(st).split('$'); if (a.length !== 3) return false;
  const k = crypto.scryptSync(String(p), a[1], 64).toString('hex');
  try { return crypto.timingSafeEqual(Buffer.from(k, 'hex'), Buffer.from(a[2], 'hex')); } catch (e) { return false; }
}
const hashPassword = async (p) => bcrypt ? bcrypt.hash(String(p), 12) : scryptHash(p);
async function verifyPassword(p, st) {
  if (!st) return false;
  if (String(st).startsWith('scrypt$')) return scryptVerify(p, st);
  if (!bcrypt) return false;
  try { return await bcrypt.compare(String(p), st); } catch (e) { return false; }
}

/* ---------- база ---------- */
const sqlite3 = require('sqlite3').verbose();
const DB_PATH = process.env.DB_PATH || path.join(ROOT, 'database.sqlite');
const db = new sqlite3.Database(DB_PATH);
const hashString = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const run = (sql, p = []) => new Promise((r) => { db.run(sql, p, function (e) { r({ err: e, lastID: this && this.lastID }); }); });
const get = (sql, p = []) => new Promise((r) => { db.get(sql, p, (e, x) => r(e ? null : x)); });
const all = (sql, p = []) => new Promise((r) => { db.all(sql, p, (e, x) => r(e || !x ? [] : x)); });

async function ensureSchema() {
  await run(`CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT, nickname TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
    age INTEGER NOT NULL, gender TEXT NOT NULL, avatar_type TEXT DEFAULT 'auto', avatar_bg_color TEXT,
    avatar_content TEXT, is_listener BOOLEAN DEFAULT 0, is_online BOOLEAN DEFAULT 0, is_busy BOOLEAN DEFAULT 0,
    is_banned BOOLEAN DEFAULT 0, is_shadow_banned BOOLEAN DEFAULT 0, ban_expires DATETIME, fingerprint_hash TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  const cols = (await all('PRAGMA table_info(users)')).map((c) => c.name);
  if (!cols.includes('email')) await run('ALTER TABLE users ADD COLUMN email TEXT');
  if (!cols.includes('email_verified')) {
    await run('ALTER TABLE users ADD COLUMN email_verified BOOLEAN DEFAULT 0');
    await run('UPDATE users SET email_verified=1 WHERE email IS NULL');
  }
  await run('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email) WHERE email IS NOT NULL');
  await run(`CREATE TABLE IF NOT EXISTS pending_registrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE NOT NULL, nickname TEXT NOT NULL, payload TEXT NOT NULL,
    code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, attempts INTEGER DEFAULT 0, resend_after INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  await run('CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT)');
  await run(`CREATE TABLE IF NOT EXISTS sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, storyteller_id INTEGER,
    listener_id INTEGER, mode TEXT DEFAULT 'text', started_at DATETIME DEFAULT CURRENT_TIMESTAMP, ended_at DATETIME, status TEXT DEFAULT 'active')`);
  await run(`CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER,
    sender_id INTEGER, text TEXT NOT NULL, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  await run(`CREATE TABLE IF NOT EXISTS ratings (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, rater_id INTEGER,
    rated_user_id INTEGER, role_of_rater TEXT, score INTEGER, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  await run(`CREATE TABLE IF NOT EXISTS reported_sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, reported_user_id INTEGER,
    reporter_user_id INTEGER, session_id INTEGER, chat_log TEXT, call_log TEXT, html_snapshot TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  await run(`CREATE TABLE IF NOT EXISTS reports (id INTEGER PRIMARY KEY AUTOINCREMENT, reporter_id INTEGER, reported_id INTEGER,
    session_id INTEGER, reason TEXT NOT NULL, evidence_log_id INTEGER, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  await run(`CREATE TABLE IF NOT EXISTS banned_users (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER,
    fingerprint_hash TEXT, ip_hash TEXT, ban_type TEXT, banned_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  await run(`CREATE TABLE IF NOT EXISTS test_questions (id INTEGER PRIMARY KEY AUTOINCREMENT, question_text TEXT NOT NULL,
    option_a TEXT NOT NULL, option_b TEXT NOT NULL, option_c TEXT NOT NULL, option_d TEXT NOT NULL, correct_option TEXT, related_step INTEGER)`);
  await run('CREATE TABLE IF NOT EXISTS bad_words (word TEXT UNIQUE)');

  const q = await get('SELECT COUNT(*) AS n FROM test_questions');
  if (!q || q.n === 0) {
    for (const r of [
      ['Твоя главная задача как слушателя?','Давать советы','Быть рядом и слышать','Решать проблемы собеседника','Переводить тему на себя','B',1],
      ['Что делать, если собеседник замолчал?','Перебить','Начать говорить о себе','Дать выговориться, пауза — нормально','Завершить разговор','C',2],
      ['Как отражать чувства?',"«Всё будет хорошо»","«Я слышу тебя», «Это звучит тяжело»",'Игнорировать','Смеяться','B',3],
      ['При упоминании самоповреждения?','Испугаться и бросить','Мягко дать горячую линию','Читать мораль','Обещать тайну','B',4],
      ['Обязан знать все ответы?','Да','Нет, обязан быть рядом','Да, гуглить','Если старше','B',5],
      ['Можно перебивать?','Да','Да, поправлять','Нет, дай выговориться','Для уточнений','C',2],
      ['Тебе стало тяжело?','Терпеть','Вежливо завершить и отдохнуть','Выместить злость','Ничего','B',4],
      ['Осуждать можно?','Иногда','В мыслях','Нет, никогда','Да','C',1],
      ['Переводить на свои проблемы?','Да','Нет, фокус на рассказчике','Если серьезнее','В конце','B',1],
      ['Активное слушание?','Молчать','Возврат сути своими словами','Советы','Диктофон','B',3],
      ['Недопустимый тон?','Доброжелательный','Пассивно-агрессивный','Спокойный','Поддерживающий','B',1],
      ['Нарушают границы?','Мягко обозначить','Оскорбить','Терпеть','Сразу жалоба','A',4]
    ]) await run('INSERT INTO test_questions (question_text,option_a,option_b,option_c,option_d,correct_option,related_step) VALUES (?,?,?,?,?,?,?)', r);
  }
  const w = await get('SELECT COUNT(*) AS n FROM bad_words');
  if (!w || w.n === 0) {
    for (const x of ['хуй','xyi','пизд','pizd','бля','blya','сука','suka','мудак','mudak','fuck','f*ck','shit','блять','blat','нахуй','nahui','пидор','pidor','долбоёб','dolboeb'])
      await run('INSERT OR IGNORE INTO bad_words (word) VALUES (?)', [x]);
  }
  console.log('[db] схема готова');
}
const getSetting = async (k) => { const r = await get('SELECT value FROM app_settings WHERE key=?', [k]); return r ? r.value : null; };
const setSetting = (k, v) => run('INSERT INTO app_settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [k, v]);

/* ---------- почта ---------- */
let mail = {};
let gmailToken = { access: null, exp: 0 };
let cachedListId = null;
let lastMailError = null;

async function reloadMail() {
  const s = {};
  for (const r of await all('SELECT key,value FROM app_settings')) s[r.key] = r.value;
  mail = {
    provider: s.mail_provider || process.env.MAIL_PROVIDER || '',
    from: s.mail_from || process.env.MAIL_FROM || '',
    fromName: s.mail_from_name || process.env.MAIL_FROM_NAME || 'Слушатель',
    appPass: s.gmail_app_password || process.env.GMAIL_APP_PASSWORD || '',
    clientId: s.gmail_client_id || process.env.GMAIL_CLIENT_ID || '',
    clientSecret: s.gmail_client_secret || process.env.GMAIL_CLIENT_SECRET || '',
    refresh: s.gmail_refresh_token || process.env.GMAIL_REFRESH_TOKEN || '',
    resend: s.resend_api_key || process.env.RESEND_API_KEY || '',
    unisender: s.unisender_api_key || '',
    unisenderList: s.unisender_list_id || '',
    notisend: s.notisend_api_key || ''
  };
  cachedListId = mail.unisenderList || null;
  gmailToken = { access: null, exp: 0 };
  const st = mailStatus();
  console.log('[mail] провайдер:', st.provider, '|', st.why || 'готов');
  return st;
}
function smtpHostFor(addr) {
  const d = String(addr || '').split('@')[1] || '';
  const dom = d.toLowerCase();
  if (/gmail\.com|googlemail\.com/.test(dom)) return 'smtp.gmail.com';
  if (/mail\.ru|list\.ru|bk\.ru|inbox\.ru/.test(dom)) return 'smtp.mail.ru';
  if (/yandex\.ru|ya\.ru|yandex\.by|yandex\.kz/.test(dom)) return 'smtp.yandex.ru';
  if (/rambler\.ru/.test(dom)) return 'smtp.rambler.ru';
  return null;
}
function mailProvider() {
  const p = mail.provider;
  if ((p === 'smtp' || p === 'gmail-smtp') && mail.from && mail.appPass && smtpHostFor(mail.from)) return 'smtp';
  if (p === 'resend' && mail.resend) return 'resend';
  if (p === 'gmail-api' && mail.refresh && mail.clientId && mail.clientSecret) return 'gmail-api';
  if (p === 'unisender' && mail.unisender && mail.from) return 'unisender';
  if (p === 'notisend' && mail.notisend && mail.from) return 'notisend';
  return 'none';
}
const LABEL = { smtp: 'Своя почта (SMTP)', resend: 'Resend', 'gmail-api': 'Gmail (API)', unisender: 'Unisender', notisend: 'NotiSend', none: 'не настроена' };
function whyNot() {
  const p = mail.provider;
  if (!p) return 'Провайдер не выбран.';
  if (p === 'smtp' || p === 'gmail-smtp') {
    if (!mail.from) return 'Не указана почта.';
    if (!smtpHostFor(mail.from)) return 'Для SMTP нужна почта Gmail, Mail.ru (list.ru), Yandex или Rambler.';
    if (!mail.appPass) return 'Не указан пароль для внешнего приложения.';
  }
  if (p === 'resend' && !mail.resend) return 'Не указан API-ключ Resend.';
  if (p === 'gmail-api') {
    if (!mail.clientId) return 'Не указан Client ID.';
    if (!mail.clientSecret) return 'Не указан Client Secret.';
    if (!mail.refresh) return 'Gmail ещё не подключён.';
  }
  if (p === 'unisender' && !mail.unisender) return 'Не указан API-ключ Unisender.';
  if (p === 'notisend' && !mail.notisend) return 'Не указан API-ключ NotiSend.';
  return '';
}
function mailStatus() {
  const p = mailProvider();
  return {
    ok: p !== 'none', provider: p, providerName: LABEL[p] || p,
    from: mail.from || null, fromName: mail.fromName, chosen: mail.provider || null,
    listId: cachedListId, gmailConnected: !!mail.refresh, why: whyNot(),
    lastError: lastMailError, smtpHost: smtpHostFor(mail.from),
    devFallback: !IS_PROD && p === 'none'
  };
}

/* ---------- письмо ---------- */
function codeEmail(code, minutes) {
  const cells = String(code).split('').map((d) => '<td style="padding:0 4px;"><div style="width:44px;height:56px;line-height:56px;text-align:center;background:#F4F1EC;color:#2C2C2C;font-size:30px;font-weight:600;border-radius:14px;font-family:Georgia,serif;">' + d + '</div></td>').join('');
  const html = '<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>'
    + '<body style="margin:0;padding:0;background:#E8E4DE;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#E8E4DE;padding:32px 16px;"><tr><td align="center">'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#5A6A57;border-radius:32px;overflow:hidden;">'
    + '<tr><td style="padding:40px 32px 28px;text-align:center;">'
    + '<div style="font-family:Georgia,serif;font-size:13px;letter-spacing:4px;text-transform:uppercase;color:#C3CDBB;">Слушатель</div>'
    + '<h1 style="margin:14px 0 8px;font-family:Georgia,serif;font-size:34px;font-weight:500;color:#EDEAE5;">Подтверди почту</h1>'
    + '<p style="margin:0;font-size:15px;line-height:1.7;color:#D3D8CD;">Кто-то создаёт аккаунт в «Слушателе» с этой почтой.<br>Если это ты — введи код в приложении.</p></td></tr>'
    + '<tr><td style="padding:0 24px 32px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#EDEAE5;border-radius:24px;">'
    + '<tr><td style="padding:28px 16px 12px;text-align:center;"><div style="font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#7B7167;margin-bottom:16px;">Твой код</div>'
    + '<table role="presentation" cellpadding="0" cellspacing="0" align="center"><tr>' + cells + '</tr></table></td></tr>'
    + '<tr><td style="padding:8px 28px 28px;text-align:center;"><p style="margin:0;font-size:13px;line-height:1.6;color:#5A5A5A;">Код действует <b>' + minutes + ' минут</b>.<br>Никому его не передавай.</p></td></tr></table></td></tr>'
    + '<tr><td style="padding:0 32px 36px;text-align:center;">'
    + '<p style="margin:0 0 14px;font-size:13px;color:#C3CDBB;">Если ты не регистрировался — просто проигнорируй письмо.</p>'
    + '<p style="margin:0;font-size:11px;line-height:1.6;color:#9FAA98;">«Слушатель» — социальный подростковый проект. Мы не показываем твою почту другим и не рассылаем рекламу.<br><br>Если тебе тяжело: <b style="color:#D3D8CD;">8-800-2000-122</b> — бесплатно, круглосуточно, анонимно.</p>'
    + '</td></tr></table></td></tr></table></body></html>';
  const text = 'Слушатель — подтверждение почты\n\nТвой код: ' + code + '\n\nКод действует ' + minutes + ' минут. Никому его не передавай.\nЕсли ты не регистрировался — проигнорируй письмо.\n\nЕсли тебе тяжело: 8-800-2000-122 (бесплатно, круглосуточно, анонимно).';
  return { html, text };
}
const encWord = (s) => '=?UTF-8?B?' + Buffer.from(s, 'utf8').toString('base64') + '?=';
function buildMime(to, subject, html, text) {
  const b = 'b' + crypto.randomBytes(10).toString('hex');
  return [
    'From: ' + encWord(mail.fromName) + ' <' + mail.from + '>',
    'To: <' + to + '>',
    'Subject: ' + encWord(subject),
    'Date: ' + new Date().toUTCString(),
    'Message-ID: <' + crypto.randomBytes(12).toString('hex') + '@slushatel>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="' + b + '"', '',
    '--' + b, 'Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: base64', '',
    Buffer.from(text, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n'),
    '--' + b, 'Content-Type: text/html; charset="UTF-8"', 'Content-Transfer-Encoding: base64', '',
    Buffer.from(html, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n'),
    '--' + b + '--', ''
  ].join('\r\n');
}
async function withTimeout(pr, ms) {
  let t; const g = new Promise((_, j) => { t = setTimeout(() => j(new Error('Таймаут почтового сервиса')), ms); });
  try { return await Promise.race([pr, g]); } finally { clearTimeout(t); }
}

/* ---------- SMTP своей почты ---------- */
function smtpSend(to, mime) {
  const host = smtpHostFor(mail.from);
  if (!host) return Promise.reject(new Error('Неизвестный почтовый домен для SMTP.'));
  return new Promise((resolve, reject) => {
    const commands = [
      'EHLO slushatel', 'AUTH LOGIN',
      Buffer.from(mail.from).toString('base64'),
      Buffer.from(mail.appPass).toString('base64'),
      'MAIL FROM:<' + mail.from + '>', 'RCPT TO:<' + to + '>', 'DATA', mime + '\r\n.', 'QUIT'
    ];
    const expect = [220, 250, 334, 334, 235, 250, 250, 354, 250, 221];
    let step = 0, buf = '', done = false;
    const sock = tls.connect({ host, port: 465, servername: host });
    sock.setEncoding('utf8');
    const finish = (err) => { if (done) return; done = true; clearTimeout(timer); try { sock.destroy(); } catch (e) {} err ? reject(err) : resolve(true); };
    const timer = setTimeout(() => finish(new Error('SMTP ' + host + ' не ответил за 25 секунд. Возможно, хостинг блокирует порт 465.')), 25000);
    sock.on('error', (e) => finish(new Error('SMTP соединение: ' + e.message)));
    sock.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\r\n')) !== -1) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (/^\d{3}-/.test(line)) continue;
        const code = parseInt(line.slice(0, 3), 10);
        if (step >= commands.length) return finish(null);
        if (code !== expect[step]) {
          let msg = line;
          if (code === 535 || code === 534) {
            msg = /mail\.ru/.test(host)
              ? 'Mail.ru не принял пароль. Создай «Пароль для внешнего приложения» в account.mail.ru → Безопасность и вставь его.'
              : 'Почта не приняла пароль. Нужен именно пароль приложения, а не обычный пароль.';
          }
          return finish(new Error('SMTP: ' + msg));
        }
        sock.write(commands[step] + '\r\n'); step++;
      }
    });
    sock.on('close', () => { if (!done && step >= commands.length) finish(null); });
  });
}

/* ---------- Resend ---------- */
async function sendResend(to, subject, html, text) {
  const sender = 'onboarding@resend.dev';
  const body = { from: mail.fromName + ' <' + sender + '>', to: [to], subject, html, text };
  if (mail.from && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(mail.from)) body.reply_to = [mail.from];
  const r = await withTimeout(fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + mail.resend, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  }), 20000);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    let m = j.message || ('HTTP ' + r.status);
    if (/api key/i.test(m)) m = 'Resend не принял API-ключ. Создай новый ключ и скопируй целиком.';
    if (/testing emails|own email|verify a domain/i.test(m)) m = 'Resend без домена шлёт только на твою почту. Для друзей выбери провайдер «Своя почта (SMTP)».';
    throw new Error('Resend: ' + m);
  }
  return { provider: 'resend', id: j.id };
}

/* ---------- Gmail API ---------- */
const enc64url = (s) => Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function gmailAccess() {
  if (gmailToken.access && Date.now() < gmailToken.exp - 60000) return gmailToken.access;
  const r = await withTimeout(fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: mail.clientId, client_secret: mail.clientSecret, refresh_token: mail.refresh, grant_type: 'refresh_token' }).toString()
  }), 20000);
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error('Google не выдал токен: ' + (j.error_description || j.error || r.status));
  gmailToken = { access: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return gmailToken.access;
}
async function sendGmailApi(to, mime) {
  const at = await gmailAccess();
  const r = await withTimeout(fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST', headers: { Authorization: 'Bearer ' + at, 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw: enc64url(mime) })
  }), 20000);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Gmail API: ' + ((j.error && j.error.message) || r.status));
  return { provider: 'gmail-api', id: j.id };
}

/* ---------- Unisender / NotiSend ---------- */
async function unisenderCall(method, params) {
  const r = await withTimeout(fetch('https://api.unisender.com/ru/api/' + method, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(Object.assign({ format: 'json', api_key: mail.unisender }, params)).toString()
  }), 20000);
  const j = await r.json().catch(() => null);
  if (!j) throw new Error('Unisender ответил непонятно');
  if (j.error) throw new Error('Unisender: ' + j.error);
  return j;
}
async function sendUnisender(to, subject, html) {
  if (!cachedListId) {
    const j = await unisenderCall('getLists', {});
    const l = Array.isArray(j.result) ? j.result[0] : null;
    if (!l) throw new Error('В Unisender нет списка контактов');
    cachedListId = String(l.id); await setSetting('unisender_list_id', cachedListId);
  }
  const j = await unisenderCall('sendEmail', { email: to, sender_name: mail.fromName, sender_email: mail.from, subject, body: html, list_id: cachedListId, lang: 'ru', error_checking: '1' });
  const r = Array.isArray(j.result) ? j.result[0] : null;
  if (r && r.errors && r.errors.length) throw new Error('Unisender: ' + (r.errors[0].message || r.errors[0].code));
  return { provider: 'unisender' };
}
async function sendNotisend(to, subject, html, text) {
  let last = null;
  for (const host of ['https://api.notisend.ru/v1', 'https://api-reserve.msndr.net/v1']) {
    try {
      const r = await withTimeout(fetch(host + '/email/messages', {
        method: 'POST', headers: { Authorization: 'Bearer ' + mail.notisend, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from_email: mail.from, from_name: mail.fromName, to, subject, text, html, payment: 'subscriber_priority' })
      }), 15000);
      const b = await r.text().catch(() => '');
      if (r.ok) return { provider: 'notisend' };
      let d = ''; try { const j = JSON.parse(b); if (j.errors && j.errors[0]) d = j.errors[0].detail; } catch (e) {}
      if (r.status < 500) throw new Error('NotiSend: ' + (d || r.status));
      last = new Error('NotiSend ' + r.status);
    } catch (e) { last = e; }
  }
  throw last || new Error('NotiSend недоступен');
}

async function sendCodeInner(email, code, minutes) {
  const { html, text } = codeEmail(code, minutes);
  const subject = code + ' — код подтверждения «Слушатель»';
  const p = mailProvider();
  if (p === 'smtp') { await smtpSend(email, buildMime(email, subject, html, text)); return { provider: 'smtp' }; }
  if (p === 'resend') return sendResend(email, subject, html, text);
  if (p === 'gmail-api') return sendGmailApi(email, buildMime(email, subject, html, text));
  if (p === 'unisender') return sendUnisender(email, subject, html);
  if (p === 'notisend') return sendNotisend(email, subject, html, text);
  if (!IS_PROD) {
    console.log('\n=== КОД (почта не настроена) ===\n  Кому: ' + email + '\n  Код:  ' + code + '\n');
    return { provider: 'console', dev: true };
  }
  throw new Error('Почта не настроена. ' + whyNot());
}
async function sendCode(email, code, minutes) {
  try {
    lastMailError = null;
    return await sendCodeInner(email, code, minutes);
  } catch (e) {
    lastMailError = e.message;
    console.error('[mail]', e.message);
    throw e;
  }
}

/* ---------- утилиты ---------- */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const NICK_RE = /^[a-zA-Zа-яА-ЯёЁ0-9_]{3,20}$/;
const normEmail = (e) => String(e || '').trim().toLowerCase();
const newCode = () => String(crypto.randomInt(100000, 1000000));
const codeHash = (c, e) => hashString(c + '|' + e);
const hits = new Map();
function limited(k, n, win) {
  const now = Date.now(), r = hits.get(k);
  if (!r || now > r.until) { hits.set(k, { n: 1, until: now + win }); return true; }
  r.n++; return r.n <= n;
}
setInterval(() => { const n = Date.now(); for (const [k, v] of hits) if (n > v.until) hits.delete(k); }, 300000).unref();
setInterval(() => { db.run('DELETE FROM pending_registrations WHERE expires_at<?', [Date.now()]); }, 600000).unref();
const ipOf = (q) => (q.headers['x-forwarded-for'] || '').split(',')[0].trim() || q.ip || 'unknown';
const authenticate = (req, res, next) => {
  const t = (req.headers.authorization || '').split(' ')[1];
  if (!t) return res.status(401).json({ error: 'Нет токена' });
  jwt.verify(t, JWT_SECRET, (e, u) => { if (e) return res.status(403).json({ error: 'Неверный токен' }); req.user = u; next(); });
};
const publicUser = (u) => ({ id: u.id, nickname: u.nickname, age: u.age, gender: u.gender, avatar_type: u.avatar_type,
  avatar_bg_color: u.avatar_bg_color, avatar_content: u.avatar_content, is_listener: !!u.is_listener,
  email: u.email || null, email_verified: !!u.email_verified, created_at: u.created_at });
const signToken = (u) => jwt.sign({ id: u.id, nickname: u.nickname }, JWT_SECRET, { expiresIn: '24h' });

/* ---------- приложение ---------- */
const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });
app.set('trust proxy', 1);
app.use(cors());
app.use(express.json({ limit: '1mb' }));
try { const { ExpressPeerServer } = require('peer'); app.use('/peerjs', ExpressPeerServer(server, { path: '/' })); } catch (e) {}

app.get('/api/health', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, awake: true, build: BUILD, uptime: Math.round((Date.now() - STARTED_AT) / 1000), ts: Date.now(), node: process.version, mail: mailProvider() });
});
app.get('/api/mail-status', (req, res) => { res.set('Cache-Control', 'no-store'); res.json(mailStatus()); });
app.get('/api/diag', async (req, res) => {
  const need = ['public/index.html','public/css/style.css','public/js/app.js','public/js/auth.js','public/js/avatar.js',
    'public/js/listener.js','public/js/chat.js','public/service-worker.js','public/manifest.json'];
  const missing = need.filter((f) => !fs.existsSync(path.join(ROOT, f)));
  const rd = (f) => { try { return fs.readFileSync(path.join(ROOT, f), 'utf8'); } catch (e) { return ''; } };
  const h = rd('public/index.html'), a = rd('public/js/auth.js');
  res.set('Cache-Control', 'no-store');
  res.json({ build: BUILD, filesOk: need.length - missing.length, filesTotal: need.length, missing,
    hasEmailField: h.includes('id="reg-email"'), hasVerifyScreen: h.includes('id="verify-screen"'),
    hasVerifyLogic: a.includes('verify-email'), mail: mailStatus() });
});

/* ---------- страница настройки ---------- */
const SETUP_PAGE = `<!DOCTYPE html><html lang="ru"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1.0,viewport-fit=cover"><meta name="robots" content="noindex">
<title>Настройка почты — Слушатель</title>
<link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@500;600&family=Inter:wght@300;400;500;600&display=swap" rel="stylesheet">
<style>
:root{--bg:#242824;--line:rgba(220,216,204,.14);--line2:rgba(220,216,204,.28);--sage:#5A6A57;--sage-xl:#A8BCA8;--glow:#BCCEBC;
--text:#EDEAE5;--text2:#B8B5AE;--text3:#8A8780;--ok:#8FB08F;--warn:#C4A46A;--bad:#D49A9A;--rs:14px;--rm:22px;--rl:32px;--rf:9999px}
*{box-sizing:border-box;margin:0;padding:0;-webkit-tap-highlight-color:transparent}
body{font-family:'Inter',system-ui,sans-serif;background:var(--bg);color:var(--text);font-size:15px;line-height:1.65;min-height:100vh;
padding:calc(28px + env(safe-area-inset-top)) 18px calc(40px + env(safe-area-inset-bottom));display:flex;justify-content:center;-webkit-font-smoothing:antialiased}
.bg{position:fixed;inset:0;z-index:0;overflow:hidden;pointer-events:none}
.bg i{position:absolute;display:block;border-radius:50%;filter:blur(80px);opacity:.4}
.bg i:nth-child(1){width:60vmax;height:60vmax;left:-22vmax;top:-26vmax;background:radial-gradient(circle,#5A6A57 0%,transparent 68%);animation:d1 30s ease-in-out infinite}
.bg i:nth-child(2){width:52vmax;height:52vmax;right:-18vmax;top:10vmax;background:radial-gradient(circle,#8B9A8B 0%,transparent 66%);opacity:.22;animation:d2 38s ease-in-out infinite}
@keyframes d1{0%,100%{transform:translate(0,0) scale(1)}50%{transform:translate(5vmax,4vmax) scale(1.12)}}
@keyframes d2{0%,100%{transform:translate(0,0) scale(1.04)}50%{transform:translate(-4vmax,5vmax) scale(.94)}}
.card{position:relative;z-index:1;width:100%;max-width:520px;height:fit-content;background:rgba(44,50,44,.86);backdrop-filter:blur(20px);
border:1px solid var(--line);border-radius:var(--rl);padding:36px 28px 32px;box-shadow:0 26px 70px rgba(0,0,0,.45);animation:in .6s cubic-bezier(.22,1,.36,1) both}
@keyframes in{from{opacity:0;transform:translateY(16px)}to{opacity:1;transform:none}}
.head{display:flex;align-items:center;gap:14px;margin-bottom:22px}
.head svg{width:54px;height:54px;border-radius:15px;flex:0 0 auto;box-shadow:0 8px 22px rgba(0,0,0,.4)}
h1{font-family:'Cormorant Garamond',serif;font-size:28px;font-weight:600}
.head p{font-size:12.5px;color:var(--text3)}
.status{display:flex;align-items:flex-start;gap:10px;padding:14px 18px;margin-bottom:24px;border-radius:var(--rm);border:1px solid var(--line);background:rgba(0,0,0,.2);font-size:13.5px;line-height:1.55}
.status .dot{width:9px;height:9px;border-radius:50%;background:var(--text3);flex:0 0 auto;margin-top:6px}
.status.ok .dot{background:var(--ok);box-shadow:0 0 10px rgba(143,176,143,.7)}
.status.bad .dot{background:var(--warn)}
.status b{color:var(--text);font-weight:600}
.field{margin-bottom:18px}
.field label{display:block;font-size:13px;color:var(--text2);margin-bottom:7px}
.hint{font-size:11.5px;color:var(--text3);margin-top:6px;line-height:1.5}
input,select{width:100%;min-height:50px;padding:14px 18px;border:1.5px solid var(--line);border-radius:var(--rs);background:rgba(0,0,0,.26);color:var(--text);font:400 15px/1.3 'Inter',sans-serif}
input:focus,select:focus{outline:none;border-color:var(--sage-xl);box-shadow:0 0 0 4px rgba(168,188,168,.12)}
.btn{display:flex;align-items:center;justify-content:center;width:100%;min-height:52px;padding:14px 22px;border:1px solid transparent;border-radius:var(--rf);font:500 15px/1 'Inter',sans-serif;cursor:pointer;text-decoration:none;transition:transform .18s,background-color .2s}
.btn:active{transform:scale(.975)}
.btn.solid{background:var(--sage-xl);color:#22261F}
.btn.solid:hover{background:var(--glow);transform:translateY(-1px)}
.btn.ghost{background:transparent;border-color:var(--line2);color:var(--sage-xl)}
.btn[disabled]{opacity:.55;pointer-events:none}
.btns{display:flex;flex-direction:column;gap:10px;margin-top:22px}
.msg{margin-top:18px;padding:14px 18px;border-radius:var(--rs);font-size:13.5px;line-height:1.6;border:1px solid var(--line);background:rgba(0,0,0,.22);display:none}
.msg.on{display:block}.msg.ok{border-color:rgba(143,176,143,.45);color:var(--ok)}
.msg.bad{border-color:rgba(212,154,154,.45);color:var(--bad)}.msg.info{color:var(--text2)}
.msg code{font-family:ui-monospace,Menlo,monospace;font-size:12px;color:var(--glow);word-break:break-all}
hr{border:none;border-top:1px solid var(--line);margin:26px 0}
h2{font:600 11px/1 'Inter',sans-serif;letter-spacing:.16em;text-transform:uppercase;color:var(--sage-xl);margin-bottom:16px}
.hide{display:none}
.foot{margin-top:24px;font-size:11.5px;color:var(--text3);text-align:center;line-height:1.6}
@media(max-width:420px){.card{padding:28px 20px 26px}h1{font-size:24px}}
</style></head><body>
<div class="bg"><i></i><i></i></div>
<main class="card">
  <div class="head">
    <svg viewBox="0 0 512 512"><rect width="512" height="512" rx="112" fill="#5A6A57"/><circle cx="256" cy="250" r="196" fill="none" stroke="#DCD8CC" stroke-width="9"/>
    <g fill="#DCD8CC"><path d="M96 378C168 358 246 330 306 306C356 286 396 272 428 264" fill="none" stroke="#DCD8CC" stroke-width="9" stroke-linecap="round"/>
    <path d="M366 226C372 208 386 196 396 198C394 216 382 228 366 226Z"/><path d="M428 264C444 254 462 254 470 262C458 274 440 274 428 264Z"/>
    <path d="M226 330C202 352 172 380 146 402L156 408C182 388 212 362 236 344Z"/>
    <path d="M310 150C306 130 292 118 274 120C254 122 242 140 242 162C242 182 234 200 226 218C212 248 202 278 204 304C206 330 220 348 244 354C270 360 298 350 314 328C330 306 336 276 334 248C332 220 324 194 316 176C312 166 310 158 310 150Z"/>
    <path d="M312 146L344 156L312 166C310 158 310 152 312 146Z"/></g><circle cx="288" cy="146" r="5" fill="#5A6A57"/></svg>
    <div><h1>Настройка почты</h1><p>Слушатель · коды подтверждения</p></div>
  </div>
  <div class="status" id="st"><span class="dot"></span><span id="stt">Проверяем…</span></div>

  <h2>Способ отправки</h2>
  <div class="field"><label for="provider">Провайдер</label>
    <select id="provider">
      <option value="smtp">Своя почта (Gmail / Mail.ru / Yandex) — бесплатно, без домена</option>
      <option value="resend">Resend (без домена шлёт только на твою почту)</option>
      <option value="gmail-api">Gmail API (нужен Google Cloud)</option>
      <option value="unisender">Unisender</option>
      <option value="notisend">NotiSend</option>
    </select>
    <p class="hint" id="ph"></p></div>

  <div class="field"><label for="from">Твоя почта</label><input type="email" id="from" placeholder="ты@list.ru или ты@gmail.com" inputmode="email"></div>
  <div class="field"><label for="name">Имя отправителя</label><input type="text" id="name" value="Слушатель" maxlength="60"></div>

  <div class="field" id="f-app"><label for="app">Пароль для внешнего приложения</label>
    <input type="password" id="app" placeholder="пароль приложения, не обычный" autocomplete="off">
    <p class="hint">Mail.ru: account.mail.ru → Безопасность → Пароли для внешних приложений.<br>Gmail: myaccount.google.com → Безопасность → Пароли приложений.</p></div>

  <div id="f-api" class="hide">
    <div class="field"><label for="cid">Client ID</label><input type="text" id="cid" placeholder="...apps.googleusercontent.com" autocomplete="off"></div>
    <div class="field"><label for="csec">Client Secret</label><input type="password" id="csec" autocomplete="off"></div>
    <div class="field"><label>Адрес для Google Cloud</label><p class="hint">Добавь в Authorized redirect URIs:<br><code id="uri"></code></p></div>
    <div class="btns"><button class="btn ghost" id="connect">Подключить Gmail</button></div>
  </div>

  <div id="f-uni" class="hide"><div class="field"><label for="ukey">API-ключ сервиса</label><input type="password" id="ukey" placeholder="re_..." autocomplete="off"></div></div>

  <hr>
  <div class="field"><label for="pass">Пароль владельца</label><input type="password" id="pass" autocomplete="current-password">
    <p class="hint" id="psh">При первой настройке задаёшь этот пароль. Запомни его.</p></div>
  <div class="btns"><button class="btn solid" id="save">Сохранить настройки</button></div>
  <div class="msg" id="msg"></div>

  <hr><h2>Проверка</h2>
  <div class="field"><label for="to">Куда отправить тест (можно почту друга)</label><input type="email" id="to" inputmode="email"></div>
  <div class="btns">
    <button class="btn ghost" id="test">Отправить тестовое письмо</button>
    <button class="btn ghost" id="diag">Диагностика</button>
    <a class="btn ghost" href="/">← В приложение</a>
  </div>
  <p class="foot">Секреты хранятся в базе на сервере, в GitHub не попадают.</p>
</main>
<script>
(function(){
var $=function(i){return document.getElementById(i);},m=$('msg');
function say(h,k){m.className='msg on '+(k||'info');m.innerHTML=h;}
async function api(u,b){var r=await fetch(u,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b||{})});var d={};try{d=await r.json();}catch(e){}return{ok:r.ok,data:d};}
var HINT={
 'smtp':'Письма уходят прямо с твоей почты, кому угодно. Нужен пароль для внешнего приложения (не обычный пароль).',
 'resend':'Без своего домена Resend отправляет ТОЛЬКО на твою почту. Для друзей выбери «Своя почта».',
 'gmail-api':'Отправка через HTTPS. Нужен проект в Google Cloud и OAuth.',
 'unisender':'Бесплатный тариф разрешает отправку только на свои подтверждённые адреса.',
 'notisend':'Требует подтверждённый домен отправителя.'
};
function sync(){
 var p=$('provider').value;
 $('ph').textContent=HINT[p]||'';
 $('f-app').className=(p==='smtp')?'field':'field hide';
 $('f-api').className=p==='gmail-api'?'':'hide';
 $('f-uni').className=(p==='unisender'||p==='notisend'||p==='resend')?'':'hide';
 $('ukey').placeholder=p==='resend'?'re_...':'ключ сервиса';
}
$('provider').addEventListener('change',sync);
async function refresh(){
 try{
  var r=await fetch('/api/setup-status',{cache:'no-store'}),s=await r.json();
  var box=$('st');
  if(s.ok){box.className='status ok';$('stt').innerHTML='Работает: <b>'+s.providerName+'</b>'+(s.from?' · '+s.from:'')+(s.smtpHost?' · '+s.smtpHost:'');}
  else{box.className='status bad';$('stt').innerHTML='Не настроено. '+(s.why||'');}
  if(s.lastError){box.className='status bad';$('stt').innerHTML='Последняя ошибка почты: <b>'+s.lastError+'</b>';}
  var chosen=s.chosen==='gmail-smtp'?'smtp':s.chosen;
  if(chosen)$('provider').value=chosen;
  if(s.from){$('from').value=s.from;$('to').value=s.from;}
  if(s.fromName)$('name').value=s.fromName;
  if(s.hasOwner){$('psh').textContent='Настройки защищены паролем.';$('app').placeholder='оставь пустым, чтобы не менять';}
  $('uri').textContent=location.origin+'/api/gmail/callback';
  sync();
 }catch(e){$('st').className='status bad';$('stt').textContent='Сервер не отвечает.';}
}
$('save').addEventListener('click',async function(){
 var b=this;
 if(!$('pass').value||$('pass').value.length<6){say('Пароль — не короче 6 символов.','bad');return;}
 b.disabled=true;b.textContent='Сохраняем…';
 var r=await api('/api/setup-mail',{password:$('pass').value,provider:$('provider').value,from:$('from').value.trim(),
  fromName:$('name').value.trim()||'Слушатель',appPassword:$('app').value.trim(),clientId:$('cid').value.trim(),
  clientSecret:$('csec').value.trim(),apiKey:$('ukey').value.trim()});
 b.disabled=false;b.textContent='Сохранить настройки';
 if(!r.ok){say(r.data.error||'Не сохранилось.','bad');return;}
 $('app').value='';$('csec').value='';$('ukey').value='';
 var s=r.data.status;
 say(s.ok?('Сохранено: <b>'+s.providerName+'</b>'):('Сохранено, но ещё не готово: '+(s.why||'')), s.ok?'ok':'info');
 refresh();
});
$('connect').addEventListener('click',async function(){
 var b=this;b.disabled=true;b.textContent='Открываем Google…';
 var r=await api('/api/gmail-start',{password:$('pass').value,clientId:$('cid').value.trim(),clientSecret:$('csec').value.trim(),from:$('from').value.trim()});
 b.disabled=false;b.textContent='Подключить Gmail';
 if(!r.ok){say(r.data.error||'Не удалось начать.','bad');return;}
 window.open(r.data.url,'_blank');
 say('В новой вкладке войди в Google и разреши отправку. Потом вернись и отправь тест.','info');
});
$('test').addEventListener('click',async function(){
 var b=this;
 if(!$('to').value.trim()){say('Укажи почту.','bad');return;}
 b.disabled=true;b.textContent='Отправляем…';
 var r=await api('/api/setup-test',{password:$('pass').value,to:$('to').value.trim()});
 b.disabled=false;b.textContent='Отправить тестовое письмо';
 if(!r.ok){say(r.data.error||'Не отправилось.','bad');refresh();return;}
 if(r.data.devCode)say('Почта не настроена, код здесь: <code>'+r.data.devCode+'</code>','info');
 else say('Ушло через <b>'+r.data.provider+'</b>. Проверь входящие и «Спам».','ok');
});
$('diag').addEventListener('click',async function(){
 var b=this;b.disabled=true;b.textContent='Смотрим…';
 try{
  var r=await fetch('/api/diag',{cache:'no-store'}),d=await r.json();
  var h='Сборка: <code>'+d.build+'</code><br>Файлов: <b>'+d.filesOk+'</b> из '+d.filesTotal;
  if(d.missing.length)h+='<br>Нет: '+d.missing.join(', ');
  h+='<br>Поле почты в регистрации: <b>'+(d.hasEmailField?'да':'НЕТ')+'</b>';
  h+='<br>Экран ввода кода: <b>'+(d.hasVerifyScreen?'да':'НЕТ')+'</b>';
  h+='<br>Логика кода в auth.js: <b>'+(d.hasVerifyLogic?'да':'НЕТ')+'</b>';
  h+='<br>Почта: <b>'+d.mail.providerName+'</b>'+(d.mail.lastError?'<br>Ошибка: '+d.mail.lastError:'');
  say(h,(!d.hasEmailField||!d.hasVerifyLogic)?'bad':'ok');
 }catch(e){say('Недоступно.','bad');}
 b.disabled=false;b.textContent='Диагностика';
});
refresh();
})();
</script></body></html>`;

const sendSetup = (req, res) => { res.set('Cache-Control', 'no-store'); res.type('html').send(SETUP_PAGE); };
['/api/setup-page', '/tools/setup.html', '/tools/setup', '/setup.html', '/setup'].forEach((p) => app.get(p, sendSetup));

app.get('/api/setup-status', async (req, res) => {
  const o = await getSetting('owner_password_hash');
  res.set('Cache-Control', 'no-store');
  res.json(Object.assign({ hasOwner: !!o }, mailStatus()));
});

app.post('/api/setup-mail', async (req, res) => {
  if (!limited('setup:' + ipOf(req), 25, 600000)) return res.status(429).json({ error: 'Много попыток, подожди 10 минут.' });
  const password = String(req.body.password || '');
  if (password.length < 6) return res.status(400).json({ error: 'Пароль — не короче 6 символов.' });
  const owner = await getSetting('owner_password_hash');
  if (owner) {
    if (!(await verifyPassword(password, owner))) return res.status(403).json({ error: 'Неверный пароль владельца.' });
  } else {
    await setSetting('owner_password_hash', await hashPassword(password));
  }
  const provider = String(req.body.provider || 'smtp');
  const from = normEmail(req.body.from);
  const appPass = String(req.body.appPassword || '').replace(/\s/g, '');
  const apiKey = String(req.body.apiKey || '').trim();

  if (from && !EMAIL_RE.test(from)) return res.status(400).json({ error: 'Проверь адрес почты.' });
  if (provider === 'smtp' && from && !smtpHostFor(from)) {
    return res.status(400).json({ error: 'Для SMTP нужна почта Gmail, Mail.ru (list.ru), Yandex или Rambler.' });
  }
  await setSetting('mail_provider', provider);
  await setSetting('mail_from', from);
  await setSetting('mail_from_name', String(req.body.fromName || 'Слушатель').trim() || 'Слушатель');
  if (appPass) await setSetting('gmail_app_password', appPass);
  if (req.body.clientId) await setSetting('gmail_client_id', String(req.body.clientId).trim());
  if (req.body.clientSecret) await setSetting('gmail_client_secret', String(req.body.clientSecret).trim());
  if (apiKey) {
    if (provider === 'resend') await setSetting('resend_api_key', apiKey);
    else if (provider === 'unisender') await setSetting('unisender_api_key', apiKey);
    else await setSetting('notisend_api_key', apiKey);
  }
  lastMailError = null;
  const status = await reloadMail();
  res.json({ saved: true, status });
});

/* --- Gmail OAuth --- */
const oauthStates = new Map();
app.post('/api/gmail-start', async (req, res) => {
  const owner = await getSetting('owner_password_hash');
  if (owner && !(await verifyPassword(String(req.body.password || ''), owner))) return res.status(403).json({ error: 'Неверный пароль владельца.' });
  const cid = String(req.body.clientId || '').trim() || mail.clientId;
  const csec = String(req.body.clientSecret || '').trim() || mail.clientSecret;
  const from = normEmail(req.body.from) || mail.from;
  if (!cid || !csec) return res.status(400).json({ error: 'Укажи Client ID и Client Secret.' });
  await setSetting('gmail_client_id', cid);
  await setSetting('gmail_client_secret', csec);
  if (from) await setSetting('mail_from', from);
  await setSetting('mail_provider', 'gmail-api');
  await reloadMail();
  const state = crypto.randomBytes(16).toString('hex');
  oauthStates.set(state, Date.now() + 600000);
  const redirect = 'https://' + req.headers.host + '/api/gmail/callback';
  res.json({ url: 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
    client_id: cid, redirect_uri: redirect, response_type: 'code',
    scope: 'https://www.googleapis.com/auth/gmail.send', access_type: 'offline', prompt: 'consent', state
  }).toString() });
});

app.get('/api/gmail/callback', async (req, res) => {
  const { code, state, error } = req.query;
  const page = (t, x, ok) => '<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + t + '</title>'
    + '<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#242824;color:#EDEAE5;font-family:Inter,system-ui,sans-serif;padding:24px}'
    + '.c{max-width:420px;text-align:center;background:rgba(44,50,44,.9);border:1px solid rgba(220,216,204,.14);border-radius:32px;padding:40px 28px}'
    + 'h1{font-family:Georgia,serif;font-size:28px;font-weight:500;margin:0 0 12px;color:' + (ok ? '#8FB08F' : '#D49A9A') + '}'
    + 'p{color:#B8B5AE;font-size:15px;line-height:1.6;margin:0 0 24px}'
    + 'a{display:inline-block;padding:14px 26px;border-radius:9999px;background:#A8BCA8;color:#22261F;text-decoration:none;font-weight:500}</style></head>'
    + '<body><div class="c"><h1>' + t + '</h1><p>' + x + '</p><a href="/api/setup-page">К настройке</a></div></body></html>';
  if (error) return res.type('html').send(page('Не получилось', 'Google вернул: ' + String(error), false));
  if (!state || !oauthStates.has(state) || Date.now() > oauthStates.get(state)) return res.type('html').send(page('Ссылка устарела', 'Начни подключение заново.', false));
  oauthStates.delete(state);
  try {
    const r = await withTimeout(fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code: String(code), client_id: mail.clientId, client_secret: mail.clientSecret,
        redirect_uri: 'https://' + req.headers.host + '/api/gmail/callback', grant_type: 'authorization_code' }).toString()
    }), 20000);
    const j = await r.json().catch(() => ({}));
    if (!j.refresh_token) throw new Error(j.error_description || j.error || 'Google не выдал refresh_token');
    await setSetting('gmail_refresh_token', j.refresh_token);
    await reloadMail();
    res.type('html').send(page('Gmail подключён', 'Отправь тестовое письмо на странице настройки.', true));
  } catch (e) { res.type('html').send(page('Ошибка', String(e.message), false)); }
});

app.post('/api/setup-test', async (req, res) => {
  if (!limited('test:' + ipOf(req), 10, 600000)) return res.status(429).json({ error: 'Слишком часто.' });
  const owner = await getSetting('owner_password_hash');
  if (owner && !(await verifyPassword(String(req.body.password || ''), owner))) return res.status(403).json({ error: 'Неверный пароль владельца.' });
  const to = normEmail(req.body.to);
  if (!EMAIL_RE.test(to)) return res.status(400).json({ error: 'Укажи почту.' });
  const code = newCode();
  try {
    const info = await sendCode(to, code, 15);
    const b = { sent: true, provider: info.provider, to };
    if (info.dev) b.devCode = code;
    res.json(b);
  } catch (e) { res.status(502).json({ error: e.message }); }
});

/* ---------- статика ---------- */
app.use(express.static(path.join(ROOT, 'public'), {
  setHeaders(res, f) { if (/service-worker\.js$/.test(f) || /\.html$/.test(f)) res.setHeader('Cache-Control', 'no-cache'); }
}));

/* ---------- регистрация ---------- */
app.post('/api/validate-nickname', async (req, res) => {
  const n = String(req.body.nickname || '');
  if (!NICK_RE.test(n)) return res.json({ valid: false });
  const rows = await all('SELECT word FROM bad_words');
  const l = n.toLowerCase();
  res.json({ valid: !rows.some((r) => l.includes(r.word)) });
});

app.post('/api/register', async (req, res) => {
  if (!limited('reg:' + ipOf(req), 6, 900000)) return res.status(429).json({ error: 'Много попыток. Подожди 15 минут.' });
  const { nickname, password, age, gender, avatar_type, avatar_bg_color, avatar_content, fingerprint } = req.body;
  const email = normEmail(req.body.email), a = parseInt(age, 10);
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Проверь адрес почты.' });
  if (!NICK_RE.test(String(nickname || ''))) return res.status(400).json({ error: 'Никнейм: 3–20 символов, буквы, цифры и _' });
  if (!password || String(password).length < 6) return res.status(400).json({ error: 'Пароль не короче 6 символов.' });
  if (!(a >= 11 && a <= 19)) return res.status(400).json({ error: 'Возраст от 11 до 19 лет.' });
  const fp = hashString(fingerprint || '');
  if (await get('SELECT id FROM banned_users WHERE fingerprint_hash=?', [fp])) return res.status(403).json({ error: 'Регистрация с этого устройства невозможна.' });
  const be = await get('SELECT id,email_verified FROM users WHERE email=?', [email]);
  if (be && be.email_verified) return res.status(400).json({ error: 'Эта почта уже используется. Попробуй войти.' });
  if (await get('SELECT id FROM users WHERE nickname=?', [nickname])) return res.status(400).json({ error: 'Выбери другой никнейм.' });
  try {
    const payload = JSON.stringify({ nickname, password_hash: await hashPassword(password), age: a, gender, avatar_type, avatar_bg_color, avatar_content, fingerprint_hash: fp });
    const code = newCode();
    await run(`INSERT INTO pending_registrations (email,nickname,payload,code_hash,expires_at,attempts,resend_after) VALUES (?,?,?,?,?,0,?)
      ON CONFLICT(email) DO UPDATE SET nickname=excluded.nickname,payload=excluded.payload,code_hash=excluded.code_hash,
      expires_at=excluded.expires_at,attempts=0,resend_after=excluded.resend_after`,
      [email, nickname, payload, codeHash(code, email), Date.now() + CODE_TTL, Date.now() + RESEND_COOLDOWN]);
    const info = await sendCode(email, code, Math.round(CODE_TTL / 60000));
    const b = { needVerification: true, email, expiresIn: Math.round(CODE_TTL / 1000), resendIn: 60 };
    if (info.dev) b.devCode = code;
    res.json(b);
  } catch (e) { res.status(503).json({ error: 'Не удалось отправить письмо. ' + e.message }); }
});

app.post('/api/verify-email', async (req, res) => {
  if (!limited('vf:' + ipOf(req), 30, 900000)) return res.status(429).json({ error: 'Много попыток.' });
  const email = normEmail(req.body.email), code = String(req.body.code || '').replace(/\D/g, '');
  if (code.length !== 6) return res.status(400).json({ error: 'Код из 6 цифр.' });
  const row = await get('SELECT * FROM pending_registrations WHERE email=?', [email]);
  if (!row) return res.status(400).json({ error: 'Заявка устарела. Начни заново.', expired: true });
  if (Date.now() > row.expires_at) { await run('DELETE FROM pending_registrations WHERE id=?', [row.id]); return res.status(400).json({ error: 'Код истёк.', expired: true }); }
  if (row.attempts >= MAX_ATTEMPTS) { await run('DELETE FROM pending_registrations WHERE id=?', [row.id]); return res.status(400).json({ error: 'Много неверных попыток.', expired: true }); }
  if (codeHash(code, email) !== row.code_hash) {
    await run('UPDATE pending_registrations SET attempts=attempts+1 WHERE id=?', [row.id]);
    return res.status(400).json({ error: 'Код не подошёл. Осталось попыток: ' + (MAX_ATTEMPTS - row.attempts - 1) });
  }
  let p; try { p = JSON.parse(row.payload); } catch (e) { return res.status(400).json({ error: 'Заявка повреждена.', expired: true }); }
  const ins = await run(`INSERT INTO users (nickname,password_hash,age,gender,avatar_type,avatar_bg_color,avatar_content,fingerprint_hash,email,email_verified)
    VALUES (?,?,?,?,?,?,?,?,?,1)`, [p.nickname, p.password_hash, p.age, p.gender, p.avatar_type, p.avatar_bg_color, p.avatar_content, p.fingerprint_hash, email]);
  if (ins.err) return res.status(400).json({ error: /UNIQUE/i.test(ins.err.message) ? 'Никнейм или почта заняты.' : 'Не удалось создать аккаунт.' });
  await run('DELETE FROM pending_registrations WHERE id=?', [row.id]);
  await run('UPDATE users SET is_online=1 WHERE id=?', [ins.lastID]);
  const u = await get('SELECT * FROM users WHERE id=?', [ins.lastID]);
  res.json({ token: signToken(u), user: publicUser(u), verified: true });
});

app.post('/api/resend-code', async (req, res) => {
  if (!limited('rs:' + ipOf(req), 8, 900000)) return res.status(429).json({ error: 'Слишком часто.' });
  const email = normEmail(req.body.email);
  const row = await get('SELECT * FROM pending_registrations WHERE email=?', [email]);
  if (!row) return res.status(400).json({ error: 'Заявка устарела.', expired: true });
  const w = row.resend_after - Date.now();
  if (w > 0) return res.status(429).json({ error: 'Новый код через ' + Math.ceil(w / 1000) + ' с.', retryIn: Math.ceil(w / 1000) });
  const code = newCode();
  await run('UPDATE pending_registrations SET code_hash=?,expires_at=?,attempts=0,resend_after=? WHERE id=?',
    [codeHash(code, email), Date.now() + CODE_TTL, Date.now() + RESEND_COOLDOWN, row.id]);
  try {
    const info = await sendCode(email, code, Math.round(CODE_TTL / 60000));
    const b = { sent: true, expiresIn: Math.round(CODE_TTL / 1000), resendIn: 60 };
    if (info.dev) b.devCode = code;
    res.json(b);
  } catch (e) { res.status(503).json({ error: e.message }); }
});

app.post('/api/login', async (req, res) => {
  if (!limited('lg:' + ipOf(req), 20, 600000)) return res.status(429).json({ error: 'Много попыток. Подожди 10 минут.' });
  const login = String(req.body.nickname || req.body.login || '').trim(), password = String(req.body.password || '');
  if (!login || !password) return res.status(400).json({ error: 'Заполни оба поля.' });
  const u = await get('SELECT * FROM users WHERE nickname=? OR email=?', [login, normEmail(login)]);
  if (!u) return res.status(400).json({ error: 'Неверные данные' });
  if (u.is_banned) return res.status(403).json({ error: 'Аккаунт заблокирован.' });
  if (!(await verifyPassword(password, u.password_hash))) return res.status(400).json({ error: 'Неверные данные' });
  if (u.email && !u.email_verified) {
    const email = normEmail(u.email), code = newCode();
    const payload = JSON.stringify({ nickname: u.nickname, password_hash: u.password_hash, age: u.age, gender: u.gender,
      avatar_type: u.avatar_type, avatar_bg_color: u.avatar_bg_color, avatar_content: u.avatar_content, fingerprint_hash: u.fingerprint_hash });
    await run(`INSERT INTO pending_registrations (email,nickname,payload,code_hash,expires_at,attempts,resend_after) VALUES (?,?,?,?,?,0,?)
      ON CONFLICT(email) DO UPDATE SET code_hash=excluded.code_hash,expires_at=excluded.expires_at,attempts=0,resend_after=excluded.resend_after`,
      [email, u.nickname, payload, codeHash(code, email), Date.now() + CODE_TTL, Date.now() + RESEND_COOLDOWN]);
    try {
      const info = await sendCode(email, code, Math.round(CODE_TTL / 60000));
      const b = { needVerification: true, email, existingAccount: true, expiresIn: Math.round(CODE_TTL / 1000), resendIn: 60 };
      if (info.dev) b.devCode = code;
      return res.json(b);
    } catch (e) { return res.status(503).json({ error: 'Не удалось отправить код.' }); }
  }
  await run('UPDATE users SET fingerprint_hash=?,is_online=1 WHERE id=?', [hashString(req.body.fingerprint || ''), u.id]);
  res.json({ token: signToken(u), user: publicUser(u) });
});

/* ---------- профиль, курс, поиск ---------- */
app.get('/api/profile', authenticate, async (req, res) => {
  const u = await get('SELECT * FROM users WHERE id=?', [req.user.id]);
  if (!u) return res.status(404).json({ error: 'Не найден' });
  res.json(publicUser(u));
});
app.put('/api/profile', authenticate, async (req, res) => {
  const { nickname, age, gender, avatar_type, avatar_bg_color, avatar_content } = req.body;
  const a = parseInt(age, 10);
  if (!(a >= 11 && a <= 19)) return res.status(400).json({ error: 'Недопустимый возраст' });
  const r = await run('UPDATE users SET nickname=?,age=?,gender=?,avatar_type=?,avatar_bg_color=?,avatar_content=? WHERE id=?',
    [nickname, a, gender, avatar_type, avatar_bg_color, avatar_content, req.user.id]);
  if (r.err) return res.status(400).json({ error: 'Ошибка обновления' });
  res.json({ success: true });
});
app.get('/api/questions', authenticate, async (req, res) => {
  res.json(await all('SELECT id,question_text,option_a,option_b,option_c,option_d,related_step FROM test_questions ORDER BY RANDOM() LIMIT 7'));
});
app.post('/api/check-test', authenticate, async (req, res) => {
  const an = req.body.answers || {}, ids = Object.keys(an);
  if (!ids.length) return res.json({ passed: false, score: 0, wrongStep: 1 });
  let c = 0, ws = null;
  const rows = await all('SELECT id,correct_option,related_step FROM test_questions WHERE id IN (' + ids.map(() => '?').join(',') + ')', ids);
  rows.forEach((r) => { if (an[r.id] === r.correct_option) c++; else ws = r.related_step; });
  if (c >= 6) { await run('UPDATE users SET is_listener=1 WHERE id=?', [req.user.id]); res.json({ passed: true, score: c }); }
  else res.json({ passed: false, score: c, wrongStep: ws });
});
app.get('/api/online-listeners', authenticate, async (req, res) => {
  const { prefGender, minAge, maxAge } = req.query;
  if (maxAge - minAge > 4) return res.status(400).json({ error: 'Разница возрастов не более 4 лет' });
  let q = `SELECT id,nickname,age,gender,avatar_type,avatar_bg_color,avatar_content FROM users
    WHERE is_online=1 AND is_listener=1 AND is_busy=0 AND is_banned=0 AND is_shadow_banned=0 AND id != ?`;
  const p = [req.user.id];
  if (prefGender && prefGender !== 'Любой' && prefGender !== 'Не указывать') { q += ' AND gender=?'; p.push(prefGender); }
  q += ' AND age>=? AND age<=?'; p.push(minAge, maxAge);
  res.json(await all(q, p));
});

/* ---------- сокеты ---------- */
const activeSessions = {}, userSockets = {}, reportAttempts = {};
io.on('connection', (s) => {
  s.on('user-online', (id) => { userSockets[id] = s.id; db.run('UPDATE users SET is_online=1 WHERE id=?', [id]); });
  s.on('request-session', (d) => {
    db.get('SELECT is_shadow_banned FROM users WHERE id=?', [d.listenerId], (e, row) => {
      if (row && row.is_shadow_banned) { io.to(userSockets[d.storytellerId]).emit('session-rejected', { reason: 'Слушатель пока не готов.' }); return; }
      const sid = Date.now().toString();
      activeSessions[sid] = { storytellerId: d.storytellerId, listenerId: d.listenerId, mode: d.mode, chatLog: [], callLog: [] };
      db.run('INSERT INTO sessions (id,storyteller_id,listener_id,mode) VALUES (?,?,?,?)', [sid, d.storytellerId, d.listenerId, d.mode]);
      const ls = userSockets[d.listenerId];
      if (ls) io.to(ls).emit('session-request', { sessionId: sid, storytellerId: d.storytellerId, mode: d.mode });
      else io.to(userSockets[d.storytellerId]).emit('session-rejected', { reason: 'Слушатель оффлайн.' });
    });
  });
  s.on('respond-session', (d) => {
    const x = activeSessions[d.sessionId]; if (!x) return;
    if (d.accepted) {
      db.run('UPDATE users SET is_busy=1 WHERE id IN (?,?)', [x.storytellerId, x.listenerId]);
      io.to(userSockets[x.storytellerId]).emit('session-accepted', { sessionId: d.sessionId, mode: x.mode });
      io.to(userSockets[x.listenerId]).emit('session-accepted', { sessionId: d.sessionId, mode: x.mode });
    } else {
      db.run('UPDATE users SET is_busy=0 WHERE id=?', [x.listenerId]);
      io.to(userSockets[x.storytellerId]).emit('session-rejected', { reason: d.reason || 'Отклонено' });
      delete activeSessions[d.sessionId];
    }
  });
  s.on('send-message', (d) => {
    const x = activeSessions[d.sessionId]; if (!x) return;
    db.all('SELECT word FROM bad_words', (e, rows) => {
      const l = String(d.text).toLowerCase();
      if ((rows || []).some((r) => l.includes(r.word))) {
        io.to(userSockets[d.senderId]).emit('message-blocked', { warning: 'Сообщение содержит неподобающие слова.' });
        if (!reportAttempts[d.senderId]) reportAttempts[d.senderId] = { count: 0, resetTime: Date.now() + 300000 };
        if (Date.now() > reportAttempts[d.senderId].resetTime) reportAttempts[d.senderId] = { count: 0, resetTime: Date.now() + 300000 };
        reportAttempts[d.senderId].count++;
        if (reportAttempts[d.senderId].count >= 3) {
          db.run("UPDATE users SET is_shadow_banned=1,ban_expires=datetime('now','+24 hours') WHERE id=?", [d.senderId]);
          io.to(userSockets[d.senderId]).emit('user-banned', { type: 'shadow', duration: '24 часа' });
        }
        return;
      }
      const ts = new Date().toISOString();
      x.chatLog.push({ senderId: d.senderId, text: d.text, timestamp: ts });
      db.run('INSERT INTO messages (session_id,sender_id,text) VALUES (?,?,?)', [d.sessionId, d.senderId, d.text]);
      io.to(userSockets[x.storytellerId]).emit('new-message', { senderId: d.senderId, text: d.text, timestamp: ts });
      io.to(userSockets[x.listenerId]).emit('new-message', { senderId: d.senderId, text: d.text, timestamp: ts });
    });
  });
  s.on('webrtc-signal', (d) => { if (userSockets[d.targetId]) io.to(userSockets[d.targetId]).emit('webrtc-signal', { from: s.userId, signal: d.signal }); });
  s.on('log-call-event', (d) => { if (activeSessions[d.sessionId]) activeSessions[d.sessionId].callLog.push(Object.assign({}, d.event, { timestamp: new Date().toISOString() })); });
  s.on('sos-triggered', (d) => {
    const x = activeSessions[d.sessionId]; if (!x) return;
    const t = 'Пожалуйста, позвони на горячую линию: 8-800-2000-122. Ты важен.';
    io.to(userSockets[x.storytellerId]).emit('new-message', { senderId: 'system', text: t, timestamp: new Date().toISOString() });
    io.to(userSockets[x.listenerId]).emit('new-message', { senderId: 'system', text: t, timestamp: new Date().toISOString() });
  });
  s.on('report-user', (d) => {
    const x = activeSessions[d.sessionId];
    db.run('INSERT INTO reported_sessions (reported_user_id,reporter_user_id,session_id,chat_log,call_log,html_snapshot) VALUES (?,?,?,?,?,?)',
      [d.reportedId, d.reporterId, d.sessionId, JSON.stringify(x ? x.chatLog : []), JSON.stringify(x ? x.callLog : []), d.htmlSnapshot],
      function () {
        db.run('INSERT INTO reports (reporter_id,reported_id,session_id,reason,evidence_log_id) VALUES (?,?,?,?,?)',
          [d.reporterId, d.reportedId, d.sessionId, d.reason, this.lastID]);
        db.all("SELECT reason FROM reports WHERE reported_id=? AND timestamp>datetime('now','-24 hours')", [d.reportedId], (e, rows) => {
          const list = rows || [], h = list.filter((r) => r.reason === 'Домогательства / непристойное поведение').length;
          if (h >= 2) db.run('UPDATE users SET is_banned=1 WHERE id=?', [d.reportedId]);
          else if (h === 1) db.run('UPDATE users SET is_shadow_banned=1 WHERE id=?', [d.reportedId]);
          else if (list.length >= 5) db.run('UPDATE users SET is_banned=1 WHERE id=?', [d.reportedId]);
        });
      });
    io.to(userSockets[d.reporterId]).emit('report-success');
  });
  s.on('end-session', (d) => {
    const x = activeSessions[d.sessionId]; if (!x) return;
    db.run("UPDATE sessions SET ended_at=CURRENT_TIMESTAMP,status='ended' WHERE id=?", [d.sessionId]);
    db.run('UPDATE users SET is_busy=0 WHERE id IN (?,?)', [x.storytellerId, x.listenerId]);
    io.to(userSockets[x.storytellerId]).emit('session-ended', { sessionId: d.sessionId });
    io.to(userSockets[x.listenerId]).emit('session-ended', { sessionId: d.sessionId });
    delete activeSessions[d.sessionId];
  });
  s.on('disconnect', () => {
    const uid = Object.keys(userSockets).find((k) => userSockets[k] === s.id);
    if (uid) { delete userSockets[uid]; db.run('UPDATE users SET is_online=0,is_busy=0 WHERE id=?', [uid]); }
  });
});

/* ---------- запуск ---------- */
const PUBLIC_URL = process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL;
if (PUBLIC_URL && typeof fetch === 'function') {
  const t = PUBLIC_URL.replace(/\/+$/, '') + '/api/health';
  const ping = () => { const c = new AbortController(); const to = setTimeout(() => c.abort(), 9000);
    fetch(t, { signal: c.signal }).catch(() => {}).finally(() => clearTimeout(to)); };
  setTimeout(ping, 20000).unref();
  setInterval(ping, 600000).unref();
}
ensureSchema().then(reloadMail).catch((e) => console.error('[schema]', (e && e.stack) || e)).finally(() => {
  server.listen(PORT, '0.0.0.0', () => {
    console.log('[ready] порт ' + PORT + ' · почта: ' + mailProvider());
    console.log('[ready] настройка: /api/setup-page');
  });
});
server.on('error', (e) => console.error('[server]', (e && e.stack) || e));
process.on('SIGTERM', () => { io.close(); server.close(() => process.exit(0)); });
/* ===== Resend с собственным доменом ===== */
sendResend = async function (to, subject, html, text) {
  const freeMail = /@(gmail|googlemail|mail|list|bk|inbox|yandex|ya|rambler)\./i;
  const ownDomain = mail.from && !freeMail.test(mail.from);
  const sender = ownDomain ? mail.from : 'onboarding@resend.dev';
  const body = { from: mail.fromName + ' <' + sender + '>', to: [to], subject, html, text };
  if (mail.from && mail.from !== sender && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(mail.from)) body.reply_to = [mail.from];
  const r = await withTimeout(fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + mail.resend, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  }), 20000);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    let m = j.message || ('HTTP ' + r.status);
    if (/api key/i.test(m)) m = 'Resend не принял API-ключ. Создай новый и скопируй целиком.';
    if (/testing emails|own email/i.test(m)) m = 'Домен ещё не подтверждён в Resend. Подожди DNS и нажми Verify.';
    if (/domain|not verified|verify/i.test(m)) m = 'Домен не подтверждён в Resend. Проверь DNS-записи.';
    throw new Error('Resend: ' + m);
  }
  return { provider: 'resend', id: j.id, sender };
};
/* ===== Убираем фантомных «онлайн» и следим за живыми сокетами ===== */
// При старте сервера никто ещё не подключён — сбрасываем старые флаги
run('UPDATE users SET is_online=0, is_busy=0');

// Каждые 30 секунд проверяем: если сокета нет — помечаем оффлайн
setInterval(() => {
  for (const uid of Object.keys(userSockets)) {
    if (!io.sockets.sockets.has(userSockets[uid])) {
      delete userSockets[uid];
      db.run('UPDATE users SET is_online=0, is_busy=0 WHERE id=?', [uid]);
    }
  }
}, 30000).unref();

// Когда слушатель переподключился и освободился — снимаем старый «занят»
io.on('connection', (socket) => {
  socket.on('user-online', (userId) => {
    db.run('UPDATE users SET is_busy=0 WHERE id=?', [userId]);
  });
});
/* =========================================================
   ВОССТАНОВЛЕНИЕ ПАРОЛЯ
   ========================================================= */
run(`CREATE TABLE IF NOT EXISTS password_resets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER UNIQUE NOT NULL,
  login TEXT NOT NULL,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER DEFAULT 0,
  resend_after INTEGER DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
)`);
setInterval(() => { db.run('DELETE FROM password_resets WHERE expires_at<?', [Date.now()]); }, 600000).unref();

const maskEmail = (e) => {
  const parts = String(e).split('@');
  if (parts.length !== 2) return '';
  return parts[0].slice(0, 2) + '•••@' + parts[1];
};

function resetEmail(code, minutes) {
  const cells = String(code).split('').map((d) => '<td style="padding:0 4px;"><div style="width:44px;height:56px;line-height:56px;text-align:center;background:#F4F1EC;color:#2C2C2C;font-size:30px;font-weight:600;border-radius:14px;font-family:Georgia,serif;">' + d + '</div></td>').join('');
  const html = '<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>'
    + '<body style="margin:0;padding:0;background:#E8E4DE;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#E8E4DE;padding:32px 16px;"><tr><td align="center">'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#5A6A57;border-radius:32px;overflow:hidden;">'
    + '<tr><td style="padding:40px 32px 28px;text-align:center;">'
    + '<div style="font-family:Georgia,serif;font-size:13px;letter-spacing:4px;text-transform:uppercase;color:#C3CDBB;">Слушатель</div>'
    + '<h1 style="margin:14px 0 8px;font-family:Georgia,serif;font-size:34px;font-weight:500;color:#EDEAE5;">Восстановление пароля</h1>'
    + '<p style="margin:0;font-size:15px;line-height:1.7;color:#D3D8CD;">Кто-то запросил сброс пароля для твоего аккаунта.<br>Если это ты — введи код на странице восстановления.</p></td></tr>'
    + '<tr><td style="padding:0 24px 32px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#EDEAE5;border-radius:24px;">'
    + '<tr><td style="padding:28px 16px 12px;text-align:center;"><div style="font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#7B7167;margin-bottom:16px;">Твой код</div>'
    + '<table role="presentation" cellpadding="0" cellspacing="0" align="center"><tr>' + cells + '</tr></table></td></tr>'
    + '<tr><td style="padding:8px 28px 28px;text-align:center;"><p style="margin:0;font-size:13px;line-height:1.6;color:#5A5A5A;">Код действует <b>' + minutes + ' минут</b>.<br>Никому его не передавай.</p></td></tr></table></td></tr>'
    + '<tr><td style="padding:0 32px 36px;text-align:center;">'
    + '<p style="margin:0 0 14px;font-size:13px;color:#C3CDBB;">Если ты не запрашивал сброс — просто проигнорируй письмо. Пароль останется прежним.</p>'
    + '<p style="margin:0;font-size:11px;line-height:1.6;color:#9FAA98;">«Слушатель» — социальный подростковый проект.<br>Если тебе тяжело: <b style="color:#D3D8CD;">8-800-2000-122</b> — бесплатно, круглосуточно, анонимно.</p>'
    + '</td></tr></table></td></tr></table></body></html>';
  const text = 'Слушатель — восстановление пароля\n\nТвой код: ' + code + '\n\nКод действует ' + minutes + ' минут. Никому его не передавай.\nЕсли ты не запрашивал сброс — проигнорируй письмо, пароль останется прежним.';
  return { html, text };
}

async function dispatchMail(to, subject, html, text) {
  const p = mailProvider();
  if (p === 'smtp') { await smtpSend(to, buildMime(to, subject, html, text)); return { provider: 'smtp' }; }
  if (p === 'resend') return sendResend(to, subject, html, text);
  if (p === 'gmail-api') return sendGmailApi(to, buildMime(to, subject, html, text));
  if (p === 'unisender') return sendUnisender(to, subject, html);
  if (p === 'notisend') return sendNotisend(to, subject, html, text);
  if (!IS_PROD) {
    console.log('\n=== КОД (почта не настроена) ===\n  Кому: ' + to + '\n  Код:  ' + code + '\n');
    return { provider: 'console', dev: true };
  }
  throw new Error('Почта не настроена. ' + whyNot());
}

app.post('/api/forgot-password', async (req, res) => {
  if (!limited('forgot:' + ipOf(req), 6, 900000)) return res.status(429).json({ error: 'Слишком много попыток. Подожди 15 минут.' });
  const login = String(req.body.login || '').trim();
  if (!login) return res.status(400).json({ error: 'Введи никнейм или почту.' });

  const u = await get('SELECT * FROM users WHERE nickname=? OR email=?', [login, normEmail(login)]);
  const generic = { sent: true, expiresIn: Math.round(CODE_TTL / 1000), resendIn: 60 };
  if (!u || !u.email) return res.json(Object.assign({ email: null }, generic));

  const email = normEmail(u.email);
  const code = newCode();
  await run(`INSERT INTO password_resets (user_id,login,email,code_hash,expires_at,attempts,resend_after) VALUES (?,?,?,?,?,0,?)
    ON CONFLICT(user_id) DO UPDATE SET login=excluded.login,email=excluded.email,code_hash=excluded.code_hash,
    expires_at=excluded.expires_at,attempts=0,resend_after=excluded.resend_after`,
    [u.id, login, email, hashString(code + '|reset|' + email), Date.now() + CODE_TTL, Date.now() + RESEND_COOLDOWN]);
  try {
    const { html, text } = resetEmail(code, Math.round(CODE_TTL / 60000));
    const info = await dispatchMail(email, code + ' — восстановление пароля «Слушатель»', html, text);
    const body = Object.assign({ email: maskEmail(email) }, generic);
    if (info.dev) body.devCode = code;
    res.json(body);
  } catch (e) {
    res.status(503).json({ error: 'Не удалось отправить письмо. ' + e.message });
  }
});

app.post('/api/reset-password', async (req, res) => {
  if (!limited('reset:' + ipOf(req), 20, 900000)) return res.status(429).json({ error: 'Слишком много попыток. Подожди немного.' });
  const login = String(req.body.login || '').trim();
  const code = String(req.body.code || '').replace(/\D/g, '');
  const password = String(req.body.password || '');
  if (!login || code.length !== 6) return res.status(400).json({ error: 'Введи ник и код из 6 цифр.' });
  if (password.length < 6) return res.status(400).json({ error: 'Новый пароль — не короче 6 символов.' });

  const u = await get('SELECT * FROM users WHERE nickname=? OR email=?', [login, normEmail(login)]);
  if (!u) return res.status(400).json({ error: 'Неверный код или аккаунт.' });
  const row = await get('SELECT * FROM password_resets WHERE user_id=?', [u.id]);
  if (!row) return res.status(400).json({ error: 'Код устарел. Запроси новый.', expired: true });
  if (Date.now() > row.expires_at) { await run('DELETE FROM password_resets WHERE user_id=?', [u.id]); return res.status(400).json({ error: 'Код истёк. Запроси новый.', expired: true }); }
  if (row.attempts >= 5) { await run('DELETE FROM password_resets WHERE user_id=?', [u.id]); return res.status(400).json({ error: 'Много неверных попыток. Запроси новый код.', expired: true }); }
  if (hashString(code + '|reset|' + row.email) !== row.code_hash) {
    await run('UPDATE password_resets SET attempts=attempts+1 WHERE user_id=?', [u.id]);
    return res.status(400).json({ error: 'Код не подошёл. Осталось попыток: ' + (5 - row.attempts - 1) });
  }
  await run('UPDATE users SET password_hash=? WHERE id=?', [await hashPassword(password), u.id]);
  await run('DELETE FROM password_resets WHERE user_id=?', [u.id]);
  res.json({ reset: true });
});
