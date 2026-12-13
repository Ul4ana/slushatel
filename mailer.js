/* =========================================
   ПОЧТА «Слушатель»
   Настройки берутся из переменных окружения,
   а если их нет — из базы (со страницы /setup.html).
   ========================================= */

const { db } = require('./database');

const ENV = {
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

const IS_PROD = process.env.NODE_ENV === 'production';
const NOTISEND_HOSTS = ['https://api.notisend.ru/v1', 'https://api-reserve.msndr.net/v1'];

let cfg = Object.assign({}, ENV);
let transporter = null;
let tableReady = false;

/* ---------- таблица настроек ---------- */
function ensureTable() {
  if (tableReady) return Promise.resolve();
  return new Promise((resolve) => {
    db.run('CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT)', () => {
      tableReady = true;
      resolve();
    });
  });
}

function readAll() {
  return new Promise((resolve) => {
    db.all('SELECT key, value FROM app_settings', (err, rows) => {
      if (err || !rows) return resolve({});
      const map = {};
      rows.forEach((r) => { map[r.key] = r.value; });
      resolve(map);
    });
  });
}

async function reload() {
  await ensureTable();
  const s = await readAll();
  cfg = {
    notisend: ENV.notisend || s.notisend_api_key || '',
    brevo: ENV.brevo || s.brevo_api_key || '',
    resend: ENV.resend || s.resend_api_key || '',
    from: ENV.from || s.mail_from || '',
    fromName: ENV.fromName !== 'Слушатель' ? ENV.fromName : (s.mail_from_name || 'Слушатель'),
    smtpHost: ENV.smtpHost || s.smtp_host || '',
    smtpUser: ENV.smtpUser || s.smtp_user || '',
    smtpPass: ENV.smtpPass || s.smtp_pass || '',
    smtpPort: ENV.smtpPort || Number(s.smtp_port || 587)
  };
  buildTransport();
  return mailStatus();
}

function buildTransport() {
  transporter = null;
  if (!cfg.smtpHost || !cfg.smtpUser || !cfg.smtpPass) return;
  try {
    const nodemailer = require('nodemailer');
    transporter = nodemailer.createTransport({
      host: cfg.smtpHost,
      port: cfg.smtpPort,
      secure: cfg.smtpPort === 465,
      auth: { user: cfg.smtpUser, pass: cfg.smtpPass }
    });
  } catch (e) {
    console.warn('[mail] nodemailer недоступен:', e.message);
  }
}

function provider() {
  if (cfg.notisend) return 'notisend';
  if (cfg.brevo) return 'brevo';
  if (cfg.resend) return 'resend';
  if (transporter) return 'smtp';
  return 'none';
}

function providerLabel(p) {
  return {
    notisend: 'NotiSend (Россия)',
    brevo: 'Brevo',
    resend: 'Resend',
    smtp: 'SMTP ' + cfg.smtpHost,
    none: 'не настроена'
  }[p] || p;
}

function mailStatus() {
  const p = provider();
  return {
    ok: p !== 'none',
    provider: p,
    providerName: providerLabel(p),
    from: cfg.from || null,
    fromName: cfg.fromName,
    devFallback: !IS_PROD && p === 'none',
    source: ENV.notisend || ENV.brevo || ENV.resend ? 'env' : (p === 'none' ? 'none' : 'database')
  };
}

/* ---------- письмо ---------- */
function codeEmail(code, minutes) {
  const cells = String(code).split('').map(function (d) {
    return '<td style="padding:0 4px;"><div style="width:44px;height:56px;line-height:56px;text-align:center;'
      + 'background:#F4F1EC;color:#2C2C2C;font-size:30px;font-weight:600;border-radius:14px;'
      + 'font-family:Georgia,serif;">' + d + '</div></td>';
  }).join('');

  const html = `<!DOCTYPE html>
<html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Код подтверждения — Слушатель</title></head>
<body style="margin:0;padding:0;background:#E8E4DE;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#E8E4DE;padding:32px 16px;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#5A6A57;border-radius:32px;overflow:hidden;">
  <tr><td style="padding:40px 32px 28px;text-align:center;">
    <div style="font-family:Georgia,serif;font-size:13px;letter-spacing:4px;text-transform:uppercase;color:#C3CDBB;">Слушатель</div>
    <h1 style="margin:14px 0 8px;font-family:Georgia,serif;font-size:34px;font-weight:500;color:#EDEAE5;line-height:1.2;">Подтверди почту</h1>
    <p style="margin:0;font-size:15px;line-height:1.7;color:#D3D8CD;">
      Кто-то создаёт аккаунт в «Слушателе» с этой почтой.<br>Если это ты — введи код в приложении.
    </p>
  </td></tr>
  <tr><td style="padding:0 24px 32px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#EDEAE5;border-radius:24px;">
      <tr><td style="padding:28px 16px 12px;text-align:center;">
        <div style="font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#7B7167;margin-bottom:16px;">Твой код</div>
        <table role="presentation" cellpadding="0" cellspacing="0" align="center"><tr>${cells}</tr></table>
      </td></tr>
      <tr><td style="padding:8px 28px 28px;text-align:center;">
        <p style="margin:0;font-size:13px;line-height:1.6;color:#5A5A5A;">
          Код действует <b>${minutes} минут</b>.<br>Никому его не передавай — даже друзьям.
        </p>
      </td></tr>
    </table>
  </td></tr>
  <tr><td style="padding:0 32px 36px;text-align:center;">
    <p style="margin:0 0 14px;font-size:13px;line-height:1.6;color:#C3CDBB;">
      Если ты не регистрировался — просто проигнорируй это письмо. Ничего не случится.
    </p>
    <p style="margin:0;font-size:11px;line-height:1.6;color:#9FAA98;">
      «Слушатель» — социальный подростковый проект. Мы не показываем твою почту другим пользователям
      и не рассылаем рекламу.<br><br>
      Если тебе сейчас тяжело: <b style="color:#D3D8CD;">8-800-2000-122</b> — бесплатно, круглосуточно, анонимно.
    </p>
  </td></tr>
</table>
</td></tr></table>
</body></html>`;

  const text = `Слушатель — подтверждение почты\n\nТвой код: ${code}\n\nКод действует ${minutes} минут. Никому его не передавай.\nЕсли ты не регистрировался — просто проигнорируй письмо.\n\nЕсли тебе тяжело: 8-800-2000-122 (бесплатно, круглосуточно, анонимно).`;
  return { html, text };
}

/* ---------- helpers ---------- */
async function withTimeout(promise, ms) {
  let t;
  const guard = new Promise((_, rej) => { t = setTimeout(() => rej(new Error('Таймаут почтового сервиса')), ms); });
  try { return await Promise.race([promise, guard]); } finally { clearTimeout(t); }
}

function notisendError(status, body) {
  let detail = '';
  try {
    const j = JSON.parse(body);
    if (j && Array.isArray(j.errors) && j.errors[0]) detail = j.errors[0].detail || '';
  } catch (e) { /* не JSON */ }
  if (status === 401) return 'NotiSend не принял API-ключ. Проверь, что ключ активирован в кабинете.';
  if (status === 402) return 'На аккаунте NotiSend закончились письма или подписчики.';
  if (status === 429) return 'NotiSend просит подождать перед следующей отправкой. ' + detail;
  if (status === 422 || status === 400) return 'NotiSend отклонил письмо: ' + (detail || 'проверь адрес отправителя');
  return 'NotiSend ' + status + (detail ? ': ' + detail : '');
}

async function notisendRequest(path, options) {
  let lastErr = null;
  for (const host of NOTISEND_HOSTS) {
    try {
      const res = await withTimeout(fetch(host + path, options), 15000);
      const body = await res.text().catch(() => '');
      if (res.ok) return { ok: true, body };
      if (res.status >= 400 && res.status < 500) return { ok: false, error: notisendError(res.status, body) };
      lastErr = new Error('NotiSend ' + res.status);
    } catch (e) { lastErr = e; }
  }
  return { ok: false, error: (lastErr && lastErr.message) || 'NotiSend недоступен' };
}

/* ---------- отправка ---------- */
async function sendCode(email, code, minutes) {
  if (!tableReady) await reload();
  const { html, text } = codeEmail(code, minutes);
  const subject = `${code} — код подтверждения «Слушатель»`;
  const p = provider();

  if (p === 'notisend') {
    if (!cfg.from) throw new Error('Не указан адрес отправителя (MAIL_FROM)');
    const r = await notisendRequest('/email/messages', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + cfg.notisend, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from_email: cfg.from,
        from_name: cfg.fromName,
        to: email, subject, text, html,
        payment: 'subscriber_priority'
      })
    });
    if (!r.ok) throw new Error(r.error);
    let id = null;
    try { id = JSON.parse(r.body).id; } catch (e) { /* не JSON */ }
    return { provider: 'notisend', id };
  }

  if (p === 'brevo') {
    const res = await withTimeout(fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': cfg.brevo, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sender: { name: cfg.fromName, email: cfg.from },
        to: [{ email }], subject, htmlContent: html, textContent: text
      })
    }), 15000);
    if (!res.ok) throw new Error('Brevo ' + res.status + ': ' + (await res.text().catch(() => '')).slice(0, 200));
    return { provider: 'brevo' };
  }

  if (p === 'resend') {
    const res = await withTimeout(fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + cfg.resend, 'content-type': 'application/json' },
      body: JSON.stringify({
        from: `${cfg.fromName} <${cfg.from || 'onboarding@resend.dev'}>`,
        to: [email], subject, html, text
      })
    }), 15000);
    if (!res.ok) throw new Error('Resend ' + res.status + ': ' + (await res.text().catch(() => '')).slice(0, 200));
    return { provider: 'resend' };
  }

  if (p === 'smtp') {
    await withTimeout(transporter.sendMail({
      from: `"${cfg.fromName}" <${cfg.from || cfg.smtpUser}>`,
      to: email, subject, text, html
    }), 20000);
    return { provider: 'smtp' };
  }

  if (!IS_PROD) {
    console.log('\n=== КОД ПОДТВЕРЖДЕНИЯ (почта не настроена) ===');
    console.log('  Кому:', email, '\n  Код: ', code, '\n');
    return { provider: 'console', dev: true };
  }

  throw new Error('Почта не настроена. Открой /setup.html и введи ключ NotiSend.');
}

async function mailBalance() {
  if (provider() !== 'notisend') return null;
  const r = await notisendRequest('/email/balance', {
    method: 'GET',
    headers: { Authorization: 'Bearer ' + cfg.notisend, 'Content-Type': 'application/json' }
  });
  if (!r.ok) return { error: r.error };
  try { return JSON.parse(r.body); } catch (e) { return null; }
}

reload().catch(() => {});

module.exports = { sendCode, mailStatus, mailBalance, reload, provider, providerLabel, ensureTable };
