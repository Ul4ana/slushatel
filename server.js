require('dotenv').config();
const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');
const { ExpressPeerServer } = require('peer');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const cors = require('cors');
const { db, hashString } = require('./database');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });
const peerServer = ExpressPeerServer(server, { path: '/peerjs' });

const ROOT = __dirname;
const STARTED_AT = Date.now();
const JWT_SECRET = process.env.JWT_SECRET || 'supersecretkey_slushatel_2026';
const CODE_TTL = Math.max(3, Number(process.env.CODE_TTL_MINUTES || 15)) * 60 * 1000;
const RESEND_COOLDOWN = 60 * 1000;
const MAX_ATTEMPTS = 5;
const IS_PROD = process.env.NODE_ENV === 'production';

app.set('trust proxy', 1);
app.use(cors());
app.use(express.json({ limit: '1mb' }));

/* =========================================================
   1. СХЕМА БАЗЫ: добавляем почту и заявки, ничего не ломая
   ========================================================= */
const run = (sql, params = []) => new Promise((resolve) => {
  db.run(sql, params, function (err) { resolve({ err, lastID: this && this.lastID }); });
});
const get = (sql, params = []) => new Promise((resolve) => {
  db.get(sql, params, (err, row) => resolve(err ? null : row));
});
const all = (sql, params = []) => new Promise((resolve) => {
  db.all(sql, params, (err, rows) => resolve(err || !rows ? [] : rows));
});

async function ensureSchema() {
  const cols = (await all('PRAGMA table_info(users)')).map((c) => c.name);
  if (!cols.includes('email')) await run('ALTER TABLE users ADD COLUMN email TEXT');
  if (!cols.includes('email_verified')) {
    await run('ALTER TABLE users ADD COLUMN email_verified BOOLEAN DEFAULT 0');
    await run('UPDATE users SET email_verified = 1 WHERE email IS NULL');
  }
  await run('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email) WHERE email IS NOT NULL');

  await run(`CREATE TABLE IF NOT EXISTS pending_registrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE NOT NULL,
    nickname TEXT NOT NULL,
    payload TEXT NOT NULL,
    code_hash TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    attempts INTEGER DEFAULT 0,
    resend_after INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  await run('CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT)');
}

const getSetting = async (key) => {
  const row = await get('SELECT value FROM app_settings WHERE key = ?', [key]);
  return row ? row.value : null;
};
const setSetting = (key, value) => run(
  'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  [key, value]
);

setInterval(() => { db.run('DELETE FROM pending_registrations WHERE expires_at < ?', [Date.now()]); }, 10 * 60 * 1000);

/* =========================================================
   2. ПОЧТА: NotiSend → Brevo → Resend → SMTP
   ========================================================= */
const ENV_MAIL = {
  notisend: process.env.NOTISEND_API_KEY || '',
  brevo: process.env.BREVO_API_KEY || '',
  resend: process.env.RESEND_API_KEY || '',
  from: process.env.MAIL_FROM || '',
  fromName: process.env.MAIL_FROM_NAME || 'Слушатель',
  smtpHost: process.env.SMTP_HOST || '',
  smtpUser: process.env.SMTP_USER || '',
  smtpPass: process.env.SMTP_PASS || '',
  smtpPort: Number(process.env.SMTP_PORT || 587)
};

let mail = Object.assign({}, ENV_MAIL);
let transporter = null;
const NOTISEND_HOSTS = ['https://api.notisend.ru/v1', 'https://api-reserve.msndr.net/v1'];

function buildTransport() {
  transporter = null;
  if (!mail.smtpHost || !mail.smtpUser || !mail.smtpPass) return;
  try {
    const nodemailer = require('nodemailer');
    transporter = nodemailer.createTransport({
      host: mail.smtpHost, port: mail.smtpPort, secure: mail.smtpPort === 465,
      auth: { user: mail.smtpUser, pass: mail.smtpPass }
    });
  } catch (e) { console.warn('[mail] nodemailer не установлен — SMTP недоступен'); }
}

async function reloadMail() {
  const s = {};
  for (const row of await all('SELECT key, value FROM app_settings')) s[row.key] = row.value;
  mail = {
    notisend: ENV_MAIL.notisend || s.notisend_api_key || '',
    brevo: ENV_MAIL.brevo || s.brevo_api_key || '',
    resend: ENV_MAIL.resend || s.resend_api_key || '',
    from: ENV_MAIL.from || s.mail_from || '',
    fromName: (ENV_MAIL.fromName !== 'Слушатель' ? ENV_MAIL.fromName : (s.mail_from_name || 'Слушатель')),
    smtpHost: ENV_MAIL.smtpHost || s.smtp_host || '',
    smtpUser: ENV_MAIL.smtpUser || s.smtp_user || '',
    smtpPass: ENV_MAIL.smtpPass || s.smtp_pass || '',
    smtpPort: ENV_MAIL.smtpPort || Number(s.smtp_port || 587)
  };
  buildTransport();
  return mailStatus();
}

function mailProvider() {
  if (mail.notisend) return 'notisend';
  if (mail.brevo) return 'brevo';
  if (mail.resend) return 'resend';
  if (transporter) return 'smtp';
  return 'none';
}
function providerLabel(p) {
  return { notisend: 'NotiSend (Россия)', brevo: 'Brevo', resend: 'Resend', smtp: 'SMTP ' + mail.smtpHost, none: 'не настроена' }[p] || p;
}
function mailStatus() {
  const p = mailProvider();
  return {
    ok: p !== 'none', provider: p, providerName: providerLabel(p),
    from: mail.from || null, fromName: mail.fromName,
    devFallback: !IS_PROD && p === 'none',
    source: (ENV_MAIL.notisend || ENV_MAIL.brevo || ENV_MAIL.resend) ? 'env' : (p === 'none' ? 'none' : 'database')
  };
}

function codeEmail(code, minutes) {
  const cells = String(code).split('').map((d) =>
    '<td style="padding:0 4px;"><div style="width:44px;height:56px;line-height:56px;text-align:center;'
    + 'background:#F4F1EC;color:#2C2C2C;font-size:30px;font-weight:600;border-radius:14px;'
    + 'font-family:Georgia,serif;">' + d + '</div></td>').join('');

  const html = '<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1"><title>Код подтверждения — Слушатель</title></head>'
    + '<body style="margin:0;padding:0;background:#E8E4DE;">'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#E8E4DE;padding:32px 16px;"><tr><td align="center">'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#5A6A57;border-radius:32px;overflow:hidden;">'
    + '<tr><td style="padding:40px 32px 28px;text-align:center;">'
    + '<div style="font-family:Georgia,serif;font-size:13px;letter-spacing:4px;text-transform:uppercase;color:#C3CDBB;">Слушатель</div>'
    + '<h1 style="margin:14px 0 8px;font-family:Georgia,serif;font-size:34px;font-weight:500;color:#EDEAE5;line-height:1.2;">Подтверди почту</h1>'
    + '<p style="margin:0;font-size:15px;line-height:1.7;color:#D3D8CD;">Кто-то создаёт аккаунт в «Слушателе» с этой почтой.<br>Если это ты — введи код в приложении.</p>'
    + '</td></tr><tr><td style="padding:0 24px 32px;">'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#EDEAE5;border-radius:24px;">'
    + '<tr><td style="padding:28px 16px 12px;text-align:center;">'
    + '<div style="font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#7B7167;margin-bottom:16px;">Твой код</div>'
    + '<table role="presentation" cellpadding="0" cellspacing="0" align="center"><tr>' + cells + '</tr></table>'
    + '</td></tr><tr><td style="padding:8px 28px 28px;text-align:center;">'
    + '<p style="margin:0;font-size:13px;line-height:1.6;color:#5A5A5A;">Код действует <b>' + minutes + ' минут</b>.<br>Никому его не передавай — даже друзьям.</p>'
    + '</td></tr></table></td></tr>'
    + '<tr><td style="padding:0 32px 36px;text-align:center;">'
    + '<p style="margin:0 0 14px;font-size:13px;line-height:1.6;color:#C3CDBB;">Если ты не регистрировался — просто проигнорируй это письмо. Ничего не случится.</p>'
    + '<p style="margin:0;font-size:11px;line-height:1.6;color:#9FAA98;">«Слушатель» — социальный подростковый проект. Мы не показываем твою почту другим пользователям и не рассылаем рекламу.<br><br>'
    + 'Если тебе сейчас тяжело: <b style="color:#D3D8CD;">8-800-2000-122</b> — бесплатно, круглосуточно, анонимно.</p>'
    + '</td></tr></table></td></tr></table></body></html>';

  const text = 'Слушатель — подтверждение почты\n\nТвой код: ' + code + '\n\nКод действует ' + minutes
    + ' минут. Никому его не передавай.\nЕсли ты не регистрировался — просто проигнорируй письмо.\n\n'
    + 'Если тебе тяжело: 8-800-2000-122 (бесплатно, круглосуточно, анонимно).';
  return { html, text };
}

async function withTimeout(promise, ms) {
  let t;
  const guard = new Promise((_, rej) => { t = setTimeout(() => rej(new Error('Таймаут почтового сервиса')), ms); });
  try { return await Promise.race([promise, guard]); } finally { clearTimeout(t); }
}

function notisendError(status, body) {
  let detail = '';
  try { const j = JSON.parse(body); if (j && j.errors && j.errors[0]) detail = j.errors[0].detail || ''; } catch (e) {}
  if (status === 401) return 'NotiSend не принял API-ключ. Проверь, что ключ активирован в кабинете.';
  if (status === 402) return 'На аккаунте NotiSend закончились письма или подписчики.';
  if (status === 429) return 'NotiSend просит подождать перед следующей отправкой. ' + detail;
  if (status === 422 || status === 400) return 'NotiSend отклонил письмо: ' + (detail || 'проверь адрес отправителя');
  return 'NotiSend ' + status + (detail ? ': ' + detail : '');
}

async function notisendRequest(p, options) {
  let lastErr = null;
  for (const host of NOTISEND_HOSTS) {
    try {
      const res = await withTimeout(fetch(host + p, options), 15000);
      const body = await res.text().catch(() => '');
      if (res.ok) return { ok: true, body };
      if (res.status >= 400 && res.status < 500) return { ok: false, error: notisendError(res.status, body) };
      lastErr = new Error('NotiSend ' + res.status);
    } catch (e) { lastErr = e; }
  }
  return { ok: false, error: (lastErr && lastErr.message) || 'NotiSend недоступен' };
}

async function sendCode(email, code, minutes) {
  const { html, text } = codeEmail(code, minutes);
  const subject = code + ' — код подтверждения «Слушатель»';
  const p = mailProvider();

  if (p === 'notisend') {
    if (!mail.from) throw new Error('Не указан адрес отправителя');
    const r = await notisendRequest('/email/messages', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + mail.notisend, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from_email: mail.from, from_name: mail.fromName, to: email,
        subject, text, html, payment: 'subscriber_priority'
      })
    });
    if (!r.ok) throw new Error(r.error);
    let id = null; try { id = JSON.parse(r.body).id; } catch (e) {}
    return { provider: 'notisend', id };
  }

  if (p === 'brevo') {
    const res = await withTimeout(fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': mail.brevo, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ sender: { name: mail.fromName, email: mail.from }, to: [{ email }], subject, htmlContent: html, textContent: text })
    }), 15000);
    if (!res.ok) throw new Error('Brevo ' + res.status);
    return { provider: 'brevo' };
  }

  if (p === 'resend') {
    const res = await withTimeout(fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + mail.resend, 'content-type': 'application/json' },
      body: JSON.stringify({ from: mail.fromName + ' <' + (mail.from || 'onboarding@resend.dev') + '>', to: [email], subject, html, text })
    }), 15000);
    if (!res.ok) throw new Error('Resend ' + res.status);
    return { provider: 'resend' };
  }

  if (p === 'smtp') {
    await withTimeout(transporter.sendMail({
      from: '"' + mail.fromName + '" <' + (mail.from || mail.smtpUser) + '>', to: email, subject, text, html
    }), 20000);
    return { provider: 'smtp' };
  }

  if (!IS_PROD) {
    console.log('\n=== КОД ПОДТВЕРЖДЕНИЯ (почта не настроена) ===\n  Кому: ' + email + '\n  Код:  ' + code + '\n');
    return { provider: 'console', dev: true };
  }
  throw new Error('Почта не настроена. Открой /tools/setup.html и введи ключ NotiSend.');
}

async function mailBalance() {
  if (mailProvider() !== 'notisend') return null;
  const r = await notisendRequest('/email/balance', {
    method: 'GET', headers: { Authorization: 'Bearer ' + mail.notisend, 'Content-Type': 'application/json' }
  });
  if (!r.ok) return { error: r.error };
  try { return JSON.parse(r.body); } catch (e) { return null; }
}

/* =========================================================
   3. УТИЛИТЫ
   ========================================================= */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const NICK_RE = /^[a-zA-Zа-яА-ЯёЁ0-9_]{3,20}$/;
const normEmail = (e) => String(e || '').trim().toLowerCase();
const newCode = () => String(crypto.randomInt(100000, 1000000));
const codeHash = (code, email) => hashString(code + '|' + email);

const hits = new Map();
function limited(key, limit, windowMs) {
  const now = Date.now();
  const rec = hits.get(key);
  if (!rec || now > rec.until) { hits.set(key, { n: 1, until: now + windowMs }); return true; }
  rec.n++;
  return rec.n <= limit;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (now > v.until) hits.delete(k); }, 5 * 60 * 1000);
const ipOf = (req) => (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || 'unknown';

const authenticate = (req, res, next) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Нет токена' });
  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) return res.status(403).json({ error: 'Неверный токен' });
    req.user = user; next();
  });
};

const publicUser = (u) => ({
  id: u.id, nickname: u.nickname, age: u.age, gender: u.gender,
  avatar_type: u.avatar_type, avatar_bg_color: u.avatar_bg_color, avatar_content: u.avatar_content,
  is_listener: !!u.is_listener, email: u.email || null, email_verified: !!u.email_verified, created_at: u.created_at
});
const signToken = (u) => jwt.sign({ id: u.id, nickname: u.nickname }, JWT_SECRET, { expiresIn: '24h' });

/* =========================================================
   4. ЗДОРОВЬЕ И ДИАГНОСТИКА
   ========================================================= */
app.get('/api/health', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, awake: true, uptime: Math.round((Date.now() - STARTED_AT) / 1000), ts: Date.now(), build: 'mail-inline-1' });
});
app.get('/api/ping', (req, res) => { res.set('Cache-Control', 'no-store'); res.type('text').send('pong'); });
app.get('/api/mail-status', (req, res) => { res.set('Cache-Control', 'no-store'); res.json(mailStatus()); });

app.get('/api/diag', async (req, res) => {
  const need = [
    'server.js', 'database.js', 'package.json',
    'public/index.html', 'public/manifest.json', 'public/service-worker.js', 'public/offline.html',
    'public/css/style.css', 'public/css/wake.css',
    'public/js/app.js', 'public/js/auth.js', 'public/js/avatar.js', 'public/js/listener.js',
    'public/js/chat.js', 'public/js/boot.js', 'public/js/pwa.js', 'public/icons/icon.svg'
  ];
  const missing = need.filter((f) => !fs.existsSync(path.join(ROOT, f)));
  const readSafe = (f) => { try { return fs.readFileSync(path.join(ROOT, f), 'utf8'); } catch (e) { return ''; } };
  const html = readSafe('public/index.html');
  const auth = readSafe('public/js/auth.js');
  const cols = (await all('PRAGMA table_info(users)')).map((c) => c.name);

  res.set('Cache-Control', 'no-store');
  res.json({
    build: 'mail-inline-1',
    filesTotal: need.length, filesOk: need.length - missing.length, missing,
    hasEmailField: html.includes('id="reg-email"'),
    hasVerifyScreen: html.includes('id="verify-screen"'),
    hasVerifyLogic: auth.includes('verify-email'),
    hasEmailColumn: cols.includes('email'),
    hasEmailVerifiedColumn: cols.includes('email_verified'),
    mail: mailStatus(), node: process.version
  });
});

/* =========================================================
   5. СТРАНИЦА НАСТРОЙКИ (встроена в сервер)
   ========================================================= */
const SETUP_PAGE = `<!DOCTYPE html>
<html lang="ru"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1.0,viewport-fit=cover">
<meta name="robots" content="noindex,nofollow"><title>Настройка почты — Слушатель</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@500;600&family=Inter:wght@300;400;500;600&display=swap" rel="stylesheet">
<style>
:root{--bg:#242824;--line:rgba(220,216,204,.14);--line2:rgba(220,216,204,.28);--sage:#5A6A57;--sage-l:#8B9A8B;
--sage-xl:#A8BCA8;--glow:#BCCEBC;--text:#EDEAE5;--text2:#B8B5AE;--text3:#8A8780;--ok:#8FB08F;--warn:#C4A46A;--bad:#D49A9A;
--rs:14px;--rm:22px;--rl:32px;--rf:9999px}
*{box-sizing:border-box;margin:0;padding:0;-webkit-tap-highlight-color:transparent}
body{font-family:'Inter',system-ui,sans-serif;background:var(--bg);color:var(--text);font-size:15px;line-height:1.65;min-height:100vh;
padding:calc(28px + env(safe-area-inset-top)) 18px calc(40px + env(safe-area-inset-bottom));display:flex;align-items:flex-start;justify-content:center;-webkit-font-smoothing:antialiased}
.bg{position:fixed;inset:0;z-index:0;overflow:hidden;pointer-events:none}
.bg i{position:absolute;display:block;border-radius:50%;filter:blur(80px);opacity:.4}
.bg i:nth-child(1){width:60vmax;height:60vmax;left:-22vmax;top:-26vmax;background:radial-gradient(circle,#5A6A57 0%,transparent 68%);animation:d1 30s ease-in-out infinite}
.bg i:nth-child(2){width:52vmax;height:52vmax;right:-18vmax;top:10vmax;background:radial-gradient(circle,#8B9A8B 0%,transparent 66%);opacity:.22;animation:d2 38s ease-in-out infinite}
@keyframes d1{0%,100%{transform:translate(0,0) scale(1)}50%{transform:translate(5vmax,4vmax) scale(1.12)}}
@keyframes d2{0%,100%{transform:translate(0,0) scale(1.04)}50%{transform:translate(-4vmax,5vmax) scale(.94)}}
.card{position:relative;z-index:1;width:100%;max-width:520px;background:rgba(44,50,44,.86);backdrop-filter:blur(20px);
-webkit-backdrop-filter:blur(20px);border:1px solid var(--line);border-radius:var(--rl);padding:36px 28px 32px;
box-shadow:0 26px 70px rgba(0,0,0,.45);animation:in .6s cubic-bezier(.22,1,.36,1) both}
@keyframes in{from{opacity:0;transform:translateY(16px)}to{opacity:1;transform:none}}
.head{display:flex;align-items:center;gap:14px;margin-bottom:22px}
.head svg{width:54px;height:54px;border-radius:15px;flex:0 0 auto;box-shadow:0 8px 22px rgba(0,0,0,.4)}
h1{font-family:'Cormorant Garamond',serif;font-size:28px;font-weight:600;line-height:1.15}
.head p{font-size:12.5px;color:var(--text3)}
.status{display:flex;align-items:center;gap:10px;padding:14px 18px;margin-bottom:24px;border-radius:var(--rm);border:1px solid var(--line);background:rgba(0,0,0,.2);font-size:13.5px}
.status .dot{width:9px;height:9px;border-radius:50%;flex:0 0 auto;background:var(--text3)}
.status.ok .dot{background:var(--ok);box-shadow:0 0 10px rgba(143,176,143,.7)}
.status.bad .dot{background:var(--warn);box-shadow:0 0 10px rgba(196,164,106,.7)}
.status b{color:var(--text);font-weight:600}
.field{margin-bottom:18px}
.field label{display:block;font-size:13px;color:var(--text2);margin-bottom:7px}
.field .hint{font-size:11.5px;color:var(--text3);margin-top:6px;line-height:1.5}
input{width:100%;min-height:50px;padding:14px 18px;border:1.5px solid var(--line);border-radius:var(--rs);background:rgba(0,0,0,.26);color:var(--text);font:400 15px/1.3 'Inter',sans-serif;transition:border-color .2s,box-shadow .2s}
input::placeholder{color:var(--text3)}
input:focus{outline:none;border-color:var(--sage-xl);box-shadow:0 0 0 4px rgba(168,188,168,.12)}
input[type=password]{letter-spacing:.1em}
.btn{display:flex;align-items:center;justify-content:center;gap:9px;width:100%;min-height:52px;padding:14px 22px;border:1px solid transparent;border-radius:var(--rf);font:500 15px/1 'Inter',sans-serif;letter-spacing:.02em;cursor:pointer;text-decoration:none;transition:transform .18s cubic-bezier(.34,1.56,.64,1),background-color .2s,border-color .2s}
.btn:active{transform:scale(.975)}
.btn.solid{background:var(--sage-xl);color:#22261F;box-shadow:0 10px 26px rgba(168,188,168,.2)}
.btn.solid:hover{background:var(--glow);transform:translateY(-1px)}
.btn.ghost{background:transparent;border-color:var(--line2);color:var(--sage-xl)}
.btn.ghost:hover{background:rgba(168,188,168,.1);transform:translateY(-1px)}
.btn[disabled]{opacity:.55;pointer-events:none}
.btn:focus-visible{outline:2px solid var(--sage-xl);outline-offset:3px}
.btns{display:flex;flex-direction:column;gap:10px;margin-top:24px}
.msg{margin-top:18px;padding:14px 18px;border-radius:var(--rs);font-size:13.5px;line-height:1.6;border:1px solid var(--line);background:rgba(0,0,0,.22);display:none}
.msg.on{display:block}
.msg.ok{border-color:rgba(143,176,143,.45);color:var(--ok)}
.msg.bad{border-color:rgba(212,154,154,.45);color:var(--bad)}
.msg.info{color:var(--text2)}
.msg code{font-family:ui-monospace,Menlo,monospace;font-size:12.5px;color:var(--glow)}
.msg ul{margin:8px 0 0 18px}.msg li{margin-bottom:3px}
hr{border:none;border-top:1px solid var(--line);margin:28px 0}
h2{font:600 11px/1 'Inter',sans-serif;letter-spacing:.16em;text-transform:uppercase;color:var(--sage-xl);margin-bottom:16px}
.foot{margin-top:26px;font-size:11.5px;line-height:1.6;color:var(--text3);text-align:center}
@media(max-width:420px){.card{padding:28px 20px 26px}h1{font-size:24px}}
@media(prefers-reduced-motion:reduce){*{animation-duration:.001ms!important;transition-duration:.001ms!important}}
</style></head><body>
<div class="bg" aria-hidden="true"><i></i><i></i></div>
<main class="card">
  <div class="head">
    <svg viewBox="0 0 512 512" aria-hidden="true">
      <rect width="512" height="512" rx="112" fill="#5A6A57"/>
      <circle cx="256" cy="250" r="196" fill="none" stroke="#DCD8CC" stroke-width="9"/>
      <g fill="#DCD8CC">
        <path d="M96 378C168 358 246 330 306 306C356 286 396 272 428 264" fill="none" stroke="#DCD8CC" stroke-width="9" stroke-linecap="round"/>
        <path d="M366 226C372 208 386 196 396 198C394 216 382 228 366 226Z"/>
        <path d="M428 264C444 254 462 254 470 262C458 274 440 274 428 264Z"/>
        <path d="M306 306C316 292 332 286 342 290C336 304 320 310 306 306Z"/>
        <path d="M226 330C202 352 172 380 146 402L156 408C182 388 212 362 236 344Z"/>
        <path d="M310 150C306 130 292 118 274 120C254 122 242 140 242 162C242 182 234 200 226 218C212 248 202 278 204 304C206 330 220 348 244 354C270 360 298 350 314 328C330 306 336 276 334 248C332 220 324 194 316 176C312 166 310 158 310 150Z"/>
        <path d="M312 146L344 156L312 166C310 158 310 152 312 146Z"/>
      </g><circle cx="288" cy="146" r="5" fill="#5A6A57"/>
    </svg>
    <div><h1>Настройка почты</h1><p>Слушатель · подтверждение по коду</p></div>
  </div>
  <div class="status" id="status"><span class="dot"></span><span id="status-text">Проверяем…</span></div>
  <h2>Подключение NotiSend</h2>
  <div class="field"><label for="key">API-ключ NotiSend</label>
    <input type="password" id="key" placeholder="вставь ключ из кабинета" autocomplete="off" spellcheck="false">
    <p class="hint">Кабинет NotiSend → Автоматизация → API и SMTP → Параметры подключения. Нажми «Активировать», потом скопируй ключ.</p></div>
  <div class="field"><label for="from">Почта отправителя</label>
    <input type="email" id="from" placeholder="твоя-почта@mail.ru" autocomplete="email" inputmode="email">
    <p class="hint">С этого адреса будут приходить коды. Его нужно подтвердить в кабинете NotiSend.</p></div>
  <div class="field"><label for="name">Имя отправителя</label><input type="text" id="name" value="Слушатель" maxlength="60"></div>
  <hr>
  <div class="field"><label for="pass">Пароль владельца</label>
    <input type="password" id="pass" placeholder="придумай пароль для этой страницы" autocomplete="new-password">
    <p class="hint" id="pass-hint">При первой настройке ты задаёшь этот пароль. Потом он будет нужен, чтобы менять настройки. Запомни его.</p></div>
  <div class="btns"><button class="btn solid" id="save">Сохранить настройки</button></div>
  <div class="msg" id="msg" role="status" aria-live="polite"></div>
  <hr><h2>Проверка</h2>
  <div class="field"><label for="to">Куда отправить тестовое письмо</label><input type="email" id="to" placeholder="твоя-почта@mail.ru" inputmode="email"></div>
  <div class="btns">
    <button class="btn ghost" id="test">Отправить тестовое письмо</button>
    <button class="btn ghost" id="balance">Показать остаток на тарифе</button>
    <button class="btn ghost" id="diag">Диагностика: чего не хватает</button>
    <a class="btn ghost" href="/">← Вернуться в приложение</a>
  </div>
  <p class="foot">Ключ хранится в базе на сервере и не попадает в GitHub.</p>
</main>
<script>
(function(){
'use strict';
var $=function(id){return document.getElementById(id);};
var msgEl=$('msg');
function say(h,k){msgEl.className='msg on '+(k||'info');msgEl.innerHTML=h;}
function hush(){msgEl.className='msg';}
async function api(u,b){
  var r=await fetch(u,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b||{})});
  var d={};try{d=await r.json();}catch(e){}
  return {ok:r.ok,data:d};
}
async function refresh(){
  try{
    var r=await fetch('/api/setup-status',{cache:'no-store'});
    var s=await r.json();
    var box=$('status');
    if(s.configured){box.className='status ok';$('status-text').innerHTML='Почта подключена: <b>'+s.providerName+'</b> · '+(s.from||'');}
    else{box.className='status bad';$('status-text').innerHTML='Почта пока не настроена — вставь ключ ниже';}
    if(s.hasOwner){
      $('pass-hint').textContent='Настройки уже защищены паролем. Введи его, чтобы изменить или протестировать.';
      $('pass').placeholder='твой пароль владельца';
      $('key').placeholder='оставь пустым, чтобы не менять';
    }
    if(s.from){$('from').value=s.from;$('to').value=s.from;}
    if(s.fromName)$('name').value=s.fromName;
  }catch(e){
    $('status').className='status bad';
    $('status-text').textContent='Сервер не отвечает. Обнови страницу через минуту.';
  }
}
$('save').addEventListener('click',async function(){
  var b=this;hush();
  if(!$('pass').value||$('pass').value.length<6){say('Пароль владельца — не короче 6 символов.','bad');return;}
  b.disabled=true;b.textContent='Сохраняем…';
  var r=await api('/api/setup-mail',{password:$('pass').value,notisendKey:$('key').value.trim(),from:$('from').value.trim(),fromName:$('name').value.trim()||'Слушатель'});
  b.disabled=false;b.textContent='Сохранить настройки';
  if(!r.ok){say(r.data.error||'Не удалось сохранить.','bad');return;}
  $('key').value='';
  say('Сохранено. Провайдер: <b>'+r.data.status.providerName+'</b>','ok');
  refresh();
});
$('test').addEventListener('click',async function(){
  var b=this;hush();
  if(!$('to').value.trim()){say('Укажи почту, куда отправить тест.','bad');return;}
  b.disabled=true;b.textContent='Отправляем…';
  var r=await api('/api/setup-test',{password:$('pass').value,to:$('to').value.trim()});
  b.disabled=false;b.textContent='Отправить тестовое письмо';
  if(!r.ok){say(r.data.error||'Письмо не отправилось.','bad');return;}
  if(r.data.devCode)say('Почта не настроена, поэтому код здесь: <code>'+r.data.devCode+'</code>','info');
  else say('Письмо ушло через <b>'+r.data.provider+'</b>. Проверь входящие и «Спам».','ok');
});
$('balance').addEventListener('click',async function(){
  var b=this;hush();b.disabled=true;b.textContent='Спрашиваем…';
  var r=await api('/api/setup-balance',{password:$('pass').value});
  b.disabled=false;b.textContent='Показать остаток на тарифе';
  if(!r.ok){say(r.data.error||'Не удалось получить баланс.','bad');return;}
  if(r.data.tariff)say('Подписчиков доступно: <b>'+r.data.tariff.subscribers.available+'</b> из '+r.data.tariff.subscribers.total+'<br>Писем-кредитов: '+r.data.tariff.credits,'info');
  else if(r.data.error)say(r.data.error,'bad');
  else say(r.data.info||'Данных нет.','info');
});
$('diag').addEventListener('click',async function(){
  var b=this;hush();b.disabled=true;b.textContent='Смотрим…';
  try{
    var r=await fetch('/api/diag',{cache:'no-store'});
    var d=await r.json();
    var h='Сборка: <code>'+d.build+'</code><br>Файлов на месте: <b>'+d.filesOk+'</b> из '+d.filesTotal;
    if(d.missing.length)h+='<br><br>Не найдено:<ul><li>'+d.missing.join('</li><li>')+'</li></ul>';
    h+='<br><br>Поле почты в форме: <b>'+(d.hasEmailField?'да':'НЕТ — нужен новый index.html')+'</b>';
    h+='<br>Экран кода: <b>'+(d.hasVerifyScreen?'да':'НЕТ — нужен новый index.html')+'</b>';
    h+='<br>Логика кода: <b>'+(d.hasVerifyLogic?'да':'НЕТ — нужен новый auth.js')+'</b>';
    h+='<br>Колонка email в базе: <b>'+(d.hasEmailColumn?'да':'нет')+'</b>';
    h+='<br>Почта: <b>'+d.mail.providerName+'</b>';
    say(h,(!d.hasEmailField||!d.hasVerifyLogic)?'bad':'ok');
  }catch(e){say('Диагностика недоступна: '+e.message,'bad');}
  b.disabled=false;b.textContent='Диагностика: чего не хватает';
});
refresh();
})();
</script></body></html>`;

const sendSetupPage = (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.type('html').send(SETUP_PAGE);
};
['/tools/setup.html', '/tools/setup', '/setup.html', '/setup'].forEach((p) => app.get(p, sendSetupPage));

app.get('/api/setup-status', async (req, res) => {
  const owner = await getSetting('owner_password_hash');
  const s = mailStatus();
  res.set('Cache-Control', 'no-store');
  res.json({
    hasOwner: !!owner, configured: s.ok, provider: s.provider, providerName: s.providerName,
    from: s.from, fromName: s.fromName, lockedByEnv: s.source === 'env'
  });
});

app.post('/api/setup-mail', async (req, res) => {
  if (!limited('setup:' + ipOf(req), 15, 10 * 60 * 1000)) return res.status(429).json({ error: 'Слишком много попыток. Подожди 10 минут.' });
  const password = String(req.body.password || '');
  const key = String(req.body.notisendKey || '').trim();
  const from = normEmail(req.body.from);
  const fromName = String(req.body.fromName || 'Слушатель').trim() || 'Слушатель';
  if (password.length < 6) return res.status(400).json({ error: 'Пароль владельца — не короче 6 символов.' });

  const ownerHash = await getSetting('owner_password_hash');
  if (ownerHash) {
    if (!(await bcrypt.compare(password, ownerHash))) return res.status(403).json({ error: 'Неверный пароль владельца.' });
  } else {
    if (!key) return res.status(400).json({ error: 'Вставь API-ключ NotiSend.' });
    if (!EMAIL_RE.test(from)) return res.status(400).json({ error: 'Проверь адрес отправителя.' });
    await setSetting('owner_password_hash', await bcrypt.hash(password, 12));
  }
  if (key) await setSetting('notisend_api_key', key);
  if (from) await setSetting('mail_from', from);
  await setSetting('mail_from_name', fromName);
  const status = await reloadMail();
  console.log('[mail] настройки обновлены:', status.provider, status.from);
  res.json({ saved: true, status });
});

app.post('/api/setup-test', async (req, res) => {
  if (!limited('setuptest:' + ipOf(req), 8, 10 * 60 * 1000)) return res.status(429).json({ error: 'Слишком часто. Подожди немного.' });
  const password = String(req.body.password || '');
  const to = normEmail(req.body.to);
  if (!EMAIL_RE.test(to)) return res.status(400).json({ error: 'Укажи, куда отправить тестовое письмо.' });
  const ownerHash = await getSetting('owner_password_hash');
  if (ownerHash && !(await bcrypt.compare(password, ownerHash))) return res.status(403).json({ error: 'Неверный пароль владельца.' });
  const code = newCode();
  try {
    const info = await sendCode(to, code, 15);
    const body = { sent: true, provider: info.provider, to };
    if (info.dev) body.devCode = code;
    res.json(body);
  } catch (e) {
    console.error('[mail] тест не удался:', e.message);
    res.status(502).json({ error: e.message });
  }
});

app.post('/api/setup-balance', async (req, res) => {
  const password = String(req.body.password || '');
  const ownerHash = await getSetting('owner_password_hash');
  if (ownerHash && !(await bcrypt.compare(password, ownerHash))) return res.status(403).json({ error: 'Неверный пароль владельца.' });
  const b = await mailBalance();
  res.json(b || { info: 'Баланс доступен только для NotiSend' });
});

/* =========================================================
   6. СТАТИКА
   ========================================================= */
app.use(express.static('public', {
  setHeaders(res, filePath) {
    if (/service-worker\.js$/.test(filePath) || /\.html$/.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
  }
}));
app.use('/peerjs', peerServer);
app.get('/sw.js', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(ROOT, 'public/service-worker.js'));
});

/* =========================================================
   7. РЕГИСТРАЦИЯ С КОДОМ
   ========================================================= */
app.post('/api/validate-nickname', async (req, res) => {
  const nickname = String(req.body.nickname || '');
  if (!NICK_RE.test(nickname)) return res.json({ valid: false });
  const rows = await all('SELECT word FROM bad_words');
  const lower = nickname.toLowerCase();
  res.json({ valid: !rows.some((r) => lower.includes(r.word)) });
});

app.post('/api/register', async (req, res) => {
  if (!limited('reg:' + ipOf(req), 6, 15 * 60 * 1000)) return res.status(429).json({ error: 'Слишком много попыток. Подожди 15 минут.' });

  const { nickname, password, age, gender, avatar_type, avatar_bg_color, avatar_content, fingerprint } = req.body;
  const email = normEmail(req.body.email);
  const ageNum = parseInt(age, 10);

  if (!EMAIL_RE.test(email) || email.length > 254) return res.status(400).json({ error: 'Проверь адрес почты — кажется, в нём опечатка.' });
  if (!NICK_RE.test(String(nickname || ''))) return res.status(400).json({ error: 'Никнейм: 3–20 символов, буквы, цифры и _' });
  if (!password || String(password).length < 6) return res.status(400).json({ error: 'Пароль должен быть не короче 6 символов.' });
  if (!(ageNum >= 11 && ageNum <= 19)) return res.status(400).json({ error: 'Возраст должен быть от 11 до 19 лет.' });

  const fpHash = hashString(fingerprint || '');
  if (await get('SELECT id FROM banned_users WHERE fingerprint_hash = ?', [fpHash])) {
    return res.status(403).json({ error: 'Регистрация с этого устройства невозможна.' });
  }
  const byEmail = await get('SELECT id, email_verified FROM users WHERE email = ?', [email]);
  if (byEmail && byEmail.email_verified) return res.status(400).json({ error: 'Эта почта уже используется. Попробуй войти.' });
  if (await get('SELECT id FROM users WHERE nickname = ?', [nickname])) return res.status(400).json({ error: 'Пожалуйста, выбери другой никнейм.' });

  try {
    const payload = JSON.stringify({
      nickname, password_hash: await bcrypt.hash(String(password), 12), age: ageNum, gender,
      avatar_type, avatar_bg_color, avatar_content, fingerprint_hash: fpHash
    });
    const code = newCode();
    await run(
      `INSERT INTO pending_registrations (email, nickname, payload, code_hash, expires_at, attempts, resend_after)
       VALUES (?, ?, ?, ?, ?, 0, ?)
       ON CONFLICT(email) DO UPDATE SET nickname=excluded.nickname, payload=excluded.payload,
         code_hash=excluded.code_hash, expires_at=excluded.expires_at, attempts=0, resend_after=excluded.resend_after`,
      [email, nickname, payload, codeHash(code, email), Date.now() + CODE_TTL, Date.now() + RESEND_COOLDOWN]
    );
    const info = await sendCode(email, code, Math.round(CODE_TTL / 60000));
    const body = {
      needVerification: true, email,
      expiresIn: Math.round(CODE_TTL / 1000), resendIn: Math.round(RESEND_COOLDOWN / 1000), provider: info.provider
    };
    if (info.dev) body.devCode = code;
    res.json(body);
  } catch (e) {
    console.error('[mail]', e.message);
    res.status(503).json({ error: 'Не удалось отправить письмо. ' + (IS_PROD ? 'Попробуй чуть позже.' : e.message) });
  }
});

app.post('/api/verify-email', async (req, res) => {
  if (!limited('verify:' + ipOf(req), 30, 15 * 60 * 1000)) return res.status(429).json({ error: 'Слишком много попыток. Подожди немного.' });
  const email = normEmail(req.body.email);
  const code = String(req.body.code || '').replace(/\D/g, '');
  if (code.length !== 6) return res.status(400).json({ error: 'Код состоит из 6 цифр.' });

  const row = await get('SELECT * FROM pending_registrations WHERE email = ?', [email]);
  if (!row) return res.status(400).json({ error: 'Заявка не найдена или устарела. Начни регистрацию заново.', expired: true });
  if (Date.now() > row.expires_at) {
    await run('DELETE FROM pending_registrations WHERE id = ?', [row.id]);
    return res.status(400).json({ error: 'Код истёк. Отправим новый.', expired: true });
  }
  if (row.attempts >= MAX_ATTEMPTS) {
    await run('DELETE FROM pending_registrations WHERE id = ?', [row.id]);
    return res.status(400).json({ error: 'Слишком много неверных попыток. Начни заново.', expired: true });
  }
  if (codeHash(code, email) !== row.code_hash) {
    await run('UPDATE pending_registrations SET attempts = attempts + 1 WHERE id = ?', [row.id]);
    const left = MAX_ATTEMPTS - (row.attempts + 1);
    return res.status(400).json({ error: 'Код не подошёл. Осталось попыток: ' + left + '.', attemptsLeft: left });
  }

  let p;
  try { p = JSON.parse(row.payload); } catch (e) {
    return res.status(400).json({ error: 'Заявка повреждена. Начни заново.', expired: true });
  }

  const ins = await run(
    `INSERT INTO users (nickname, password_hash, age, gender, avatar_type, avatar_bg_color, avatar_content, fingerprint_hash, email, email_verified)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    [p.nickname, p.password_hash, p.age, p.gender, p.avatar_type, p.avatar_bg_color, p.avatar_content, p.fingerprint_hash, email]
  );
  if (ins.err) {
    return res.status(400).json({
      error: /UNIQUE/i.test(ins.err.message) ? 'Этот никнейм или почта уже заняты. Попробуй войти.' : 'Не удалось создать аккаунт.'
    });
  }
  await run('DELETE FROM pending_registrations WHERE id = ?', [row.id]);
  await run('UPDATE users SET is_online = 1 WHERE id = ?', [ins.lastID]);
  const user = await get('SELECT * FROM users WHERE id = ?', [ins.lastID]);
  res.json({ token: signToken(user), user: publicUser(user), verified: true });
});

app.post('/api/resend-code', async (req, res) => {
  if (!limited('resend:' + ipOf(req), 8, 15 * 60 * 1000)) return res.status(429).json({ error: 'Слишком часто. Подожди несколько минут.' });
  const email = normEmail(req.body.email);
  const row = await get('SELECT * FROM pending_registrations WHERE email = ?', [email]);
  if (!row) return res.status(400).json({ error: 'Заявка устарела. Начни регистрацию заново.', expired: true });
  const wait = row.resend_after - Date.now();
  if (wait > 0) return res.status(429).json({ error: 'Новый код можно отправить через ' + Math.ceil(wait / 1000) + ' с.', retryIn: Math.ceil(wait / 1000) });

  const code = newCode();
  await run('UPDATE pending_registrations SET code_hash=?, expires_at=?, attempts=0, resend_after=? WHERE id=?',
    [codeHash(code, email), Date.now() + CODE_TTL, Date.now() + RESEND_COOLDOWN, row.id]);
  try {
    const info = await sendCode(email, code, Math.round(CODE_TTL / 60000));
    const body = { sent: true, expiresIn: Math.round(CODE_TTL / 1000), resendIn: Math.round(RESEND_COOLDOWN / 1000) };
    if (info.dev) body.devCode = code;
    res.json(body);
  } catch (e) {
    console.error('[mail]', e.message);
    res.status(503).json({ error: 'Письмо не отправилось. Попробуй ещё раз через минуту.' });
  }
});

app.post('/api/login', async (req, res) => {
  if (!limited('login:' + ipOf(req), 20, 10 * 60 * 1000)) return res.status(429).json({ error: 'Слишком много попыток входа. Подожди 10 минут.' });
  const login = String(req.body.nickname || req.body.login || '').trim();
  const password = String(req.body.password || '');
  if (!login || !password) return res.status(400).json({ error: 'Заполни оба поля.' });

  const user = await get('SELECT * FROM users WHERE nickname = ? OR email = ?', [login, normEmail(login)]);
  if (!user) return res.status(400).json({ error: 'Неверные данные' });
  if (user.is_banned) return res.status(403).json({ error: 'Аккаунт заблокирован.' });
  if (!(await bcrypt.compare(password, user.password_hash))) return res.status(400).json({ error: 'Неверные данные' });

  if (user.email && !user.email_verified) {
    const email = normEmail(user.email);
    const code = newCode();
    const payload = JSON.stringify({
      nickname: user.nickname, password_hash: user.password_hash, age: user.age, gender: user.gender,
      avatar_type: user.avatar_type, avatar_bg_color: user.avatar_bg_color,
      avatar_content: user.avatar_content, fingerprint_hash: user.fingerprint_hash
    });
    await run(
      `INSERT INTO pending_registrations (email, nickname, payload, code_hash, expires_at, attempts, resend_after)
       VALUES (?, ?, ?, ?, ?, 0, ?)
       ON CONFLICT(email) DO UPDATE SET code_hash=excluded.code_hash, expires_at=excluded.expires_at, attempts=0, resend_after=excluded.resend_after`,
      [email, user.nickname, payload, codeHash(code, email), Date.now() + CODE_TTL, Date.now() + RESEND_COOLDOWN]
    );
    try {
      const info = await sendCode(email, code, Math.round(CODE_TTL / 60000));
      const body = {
        needVerification: true, email, existingAccount: true,
        expiresIn: Math.round(CODE_TTL / 1000), resendIn: Math.round(RESEND_COOLDOWN / 1000)
      };
      if (info.dev) body.devCode = code;
      return res.json(body);
    } catch (e) {
      return res.status(503).json({ error: 'Не удалось отправить код на почту. Попробуй позже.' });
    }
  }

  await run('UPDATE users SET fingerprint_hash = ?, is_online = 1 WHERE id = ?', [hashString(req.body.fingerprint || ''), user.id]);
  res.json({ token: signToken(user), user: publicUser(user) });
});

/* =========================================================
   8. ПРОФИЛЬ, КУРС, ПОИСК
   ========================================================= */
app.get('/api/profile', authenticate, async (req, res) => {
  const user = await get('SELECT * FROM users WHERE id = ?', [req.user.id]);
  if (!user) return res.status(404).json({ error: 'Пользователь не найден' });
  res.json(publicUser(user));
});

app.put('/api/profile', authenticate, async (req, res) => {
  const { nickname, age, gender, avatar_type, avatar_bg_color, avatar_content } = req.body;
  const ageNum = parseInt(age, 10);
  if (!(ageNum >= 11 && ageNum <= 19)) return res.status(400).json({ error: 'Недопустимый возраст' });
  const r = await run('UPDATE users SET nickname=?, age=?, gender=?, avatar_type=?, avatar_bg_color=?, avatar_content=? WHERE id=?',
    [nickname, ageNum, gender, avatar_type, avatar_bg_color, avatar_content, req.user.id]);
  if (r.err) return res.status(400).json({ error: 'Ошибка обновления' });
  res.json({ success: true });
});

app.get('/api/questions', authenticate, async (req, res) => {
  res.json(await all('SELECT id, question_text, option_a, option_b, option_c, option_d, related_step FROM test_questions ORDER BY RANDOM() LIMIT 7'));
});

app.post('/api/check-test', authenticate, async (req, res) => {
  const answers = req.body.answers || {};
  const qIds = Object.keys(answers);
  if (!qIds.length) return res.json({ passed: false, score: 0, wrongStep: 1 });
  let correct = 0, wrongStep = null;
  const rows = await all('SELECT id, correct_option, related_step FROM test_questions WHERE id IN (' + qIds.map(() => '?').join(',') + ')', qIds);
  rows.forEach((r) => { if (answers[r.id] === r.correct_option) correct++; else wrongStep = r.related_step; });
  if (correct >= 6) {
    await run('UPDATE users SET is_listener = 1 WHERE id = ?', [req.user.id]);
    res.json({ passed: true, score: correct });
  } else res.json({ passed: false, score: correct, wrongStep });
});

app.get('/api/online-listeners', authenticate, async (req, res) => {
  const { prefGender, minAge, maxAge } = req.query;
  if (maxAge - minAge > 4) return res.status(400).json({ error: 'Разница возрастов не более 4 лет' });
  let q = `SELECT id, nickname, age, gender, avatar_type, avatar_bg_color, avatar_content FROM users
           WHERE is_online=1 AND is_listener=1 AND is_busy=0 AND is_banned=0 AND is_shadow_banned=0 AND id != ?`;
  const params = [req.user.id];
  if (prefGender && prefGender !== 'Любой' && prefGender !== 'Не указывать') { q += ' AND gender = ?'; params.push(prefGender); }
  q += ' AND age >= ? AND age <= ?';
  params.push(minAge, maxAge);
  res.json(await all(q, params));
});

/* =========================================================
   9. SOCKET.IO
   ========================================================= */
const activeSessions = {};
const userSockets = {};
const reportAttempts = {};

io.on('connection', (socket) => {
  socket.on('user-online', (userId) => {
    userSockets[userId] = socket.id;
    db.run('UPDATE users SET is_online = 1 WHERE id = ?', [userId]);
  });

  socket.on('request-session', (data) => {
    const { storytellerId, listenerId, mode } = data;
    db.get('SELECT is_shadow_banned FROM users WHERE id = ?', [listenerId], (err, row) => {
      if (row && row.is_shadow_banned) {
        io.to(userSockets[storytellerId]).emit('session-rejected', { reason: 'Слушатель пока не готов. Ищем дальше...' });
        return;
      }
      const sessionId = Date.now().toString();
      activeSessions[sessionId] = { storytellerId, listenerId, mode, chatLog: [], callLog: [] };
      db.run('INSERT INTO sessions (id, storyteller_id, listener_id, mode) VALUES (?, ?, ?, ?)', [sessionId, storytellerId, listenerId, mode]);
      const ls = userSockets[listenerId];
      if (ls) io.to(ls).emit('session-request', { sessionId, storytellerId, mode });
      else io.to(userSockets[storytellerId]).emit('session-rejected', { reason: 'Слушатель оффлайн.' });
    });
  });

  socket.on('respond-session', (data) => {
    const { sessionId, accepted, reason } = data;
    const s = activeSessions[sessionId];
    if (!s) return;
    if (accepted) {
      db.run('UPDATE users SET is_busy = 1 WHERE id IN (?, ?)', [s.storytellerId, s.listenerId]);
      io.to(userSockets[s.storytellerId]).emit('session-accepted', { sessionId, mode: s.mode });
      io.to(userSockets[s.listenerId]).emit('session-accepted', { sessionId, mode: s.mode });
    } else {
      db.run('UPDATE users SET is_busy = 0 WHERE id = ?', [s.listenerId]);
      io.to(userSockets[s.storytellerId]).emit('session-rejected', { reason: reason || 'Отклонено' });
      delete activeSessions[sessionId];
    }
  });

  socket.on('send-message', (data) => {
    const { sessionId, senderId, text } = data;
    const s = activeSessions[sessionId];
    if (!s) return;
    db.all('SELECT word FROM bad_words', (err, rows) => {
      const lower = String(text).toLowerCase();
      const bad = (rows || []).some((r) => lower.includes(r.word));
      if (bad) {
        io.to(userSockets[senderId]).emit('message-blocked', { warning: 'Сообщение содержит неподобающие слова.' });
        if (!reportAttempts[senderId]) reportAttempts[senderId] = { count: 0, resetTime: Date.now() + 300000 };
        if (Date.now() > reportAttempts[senderId].resetTime) reportAttempts[senderId] = { count: 0, resetTime: Date.now() + 300000 };
        reportAttempts[senderId].count++;
        if (reportAttempts[senderId].count >= 3) {
          db.run("UPDATE users SET is_shadow_banned = 1, ban_expires = datetime('now', '+24 hours') WHERE id = ?", [senderId]);
          io.to(userSockets[senderId]).emit('user-banned', { type: 'shadow', duration: '24 часа' });
        }
        return;
      }
      const timestamp = new Date().toISOString();
      s.chatLog.push({ senderId, text, timestamp });
      db.run('INSERT INTO messages (session_id, sender_id, text) VALUES (?, ?, ?)', [sessionId, senderId, text]);
      io.to(userSockets[s.storytellerId]).emit('new-message', { senderId, text, timestamp });
      io.to(userSockets[s.listenerId]).emit('new-message', { senderId, text, timestamp });
    });
  });

  socket.on('webrtc-signal', (data) => {
    const { targetId, signal } = data;
    if (userSockets[targetId]) io.to(userSockets[targetId]).emit('webrtc-signal', { from: socket.userId, signal });
  });

  socket.on('log-call-event', (data) => {
    const { sessionId, event } = data;
    if (activeSessions[sessionId]) activeSessions[sessionId].callLog.push({ ...event, timestamp: new Date().toISOString() });
  });

  socket.on('sos-triggered', (data) => {
    const s = activeSessions[data.sessionId];
    if (s) {
      const msg = 'Пожалуйста, позвони на горячую линию: 8-800-2000-122. Ты важен.';
      io.to(userSockets[s.storytellerId]).emit('new-message', { senderId: 'system', text: msg, timestamp: new Date().toISOString() });
      io.to(userSockets[s.listenerId]).emit('new-message', { senderId: 'system', text: msg, timestamp: new Date().toISOString() });
    }
  });

  socket.on('report-user', (data) => {
    const { sessionId, reporterId, reportedId, reason, htmlSnapshot } = data;
    const s = activeSessions[sessionId];
    db.run(
      `INSERT INTO reported_sessions (reported_user_id, reporter_user_id, session_id, chat_log, call_log, html_snapshot)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [reportedId, reporterId, sessionId, JSON.stringify(s ? s.chatLog : []), JSON.stringify(s ? s.callLog : []), htmlSnapshot],
      function () {
        const evidenceId = this.lastID;
        db.run('INSERT INTO reports (reporter_id, reported_id, session_id, reason, evidence_log_id) VALUES (?, ?, ?, ?, ?)',
          [reporterId, reportedId, sessionId, reason, evidenceId]);
        db.all("SELECT reason FROM reports WHERE reported_id = ? AND timestamp > datetime('now', '-24 hours')", [reportedId], (e, rows) => {
          const list = rows || [];
          const harassment = list.filter((r) => r.reason === 'Домогательства / непристойное поведение').length;
          if (harassment >= 2) db.run('UPDATE users SET is_banned = 1 WHERE id = ?', [reportedId]);
          else if (harassment === 1) db.run('UPDATE users SET is_shadow_banned = 1 WHERE id = ?', [reportedId]);
          else if (list.length >= 5) db.run('UPDATE users SET is_banned = 1 WHERE id = ?', [reportedId]);
        });
      }
    );
    io.to(userSockets[reporterId]).emit('report-success');
  });

  socket.on('end-session', (data) => {
    const s = activeSessions[data.sessionId];
    if (s) {
      db.run("UPDATE sessions SET ended_at = CURRENT_TIMESTAMP, status='ended' WHERE id = ?", [data.sessionId]);
      db.run('UPDATE users SET is_busy = 0 WHERE id IN (?, ?)', [s.storytellerId, s.listenerId]);
      io.to(userSockets[s.storytellerId]).emit('session-ended', { sessionId: data.sessionId });
      io.to(userSockets[s.listenerId]).emit('session-ended', { sessionId: data.sessionId });
      delete activeSessions[data.sessionId];
    }
  });

  socket.on('disconnect', () => {
    const userId = Object.keys(userSockets).find((k) => userSockets[k] === socket.id);
    if (userId) {
      delete userSockets[userId];
      db.run('UPDATE users SET is_online = 0, is_busy = 0 WHERE id = ?', [userId]);
    }
  });
});

/* =========================================================
   10. KEEP-ALIVE И ЗАПУСК
   ========================================================= */
const PUBLIC_URL = process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL;
if (PUBLIC_URL) {
  const target = PUBLIC_URL.replace(/\/+$/, '') + '/api/health';
  const keepAlive = () => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 9000);
    fetch(target, { signal: ctrl.signal, cache: 'no-store' })
      .then(() => console.log('[keep-alive] бодрствуем'))
      .catch(() => {}).finally(() => clearTimeout(t));
  };
  setTimeout(keepAlive, 20000);
  setInterval(keepAlive, 10 * 60 * 1000);
}

const PORT = process.env.PORT || 3000;

ensureSchema()
  .then(reloadMail)
  .catch((e) => console.error('[schema]', e.message))
  .finally(() => {
    server.listen(PORT, () => {
      const m = mailStatus();
      console.log('Server running on port ' + PORT + ' · build mail-inline-1');
      console.log('[mail] провайдер:', m.provider, '| от кого:', m.from || 'не задан');
      console.log('[setup] страница: /tools/setup.html');
    });
  });

process.on('SIGTERM', () => { io.close(); server.close(() => process.exit(0)); });
