/* =========================================
   ПОЧТА «Слушатель»
   Три способа доставки, выбирается автоматически:
   1. Brevo API   — работает на бесплатном Render
   2. Resend API  — тоже HTTPS
   3. SMTP        — для локальной разработки
   ========================================= */

const MAIL_FROM = process.env.MAIL_FROM || '';
const FROM_NAME = process.env.MAIL_FROM_NAME || 'Слушатель';
const BREVO = process.env.BREVO_API_KEY || '';
const RESEND = process.env.RESEND_API_KEY || '';
const SMTP_HOST = process.env.SMTP_HOST || '';
const SMTP_USER = process.env.SMTP_USER || '';
const SMTP_PASS = process.env.SMTP_PASS || '';
const SMTP_PORT = Number(process.env.SMTP_PORT || 587);
const IS_PROD = process.env.NODE_ENV === 'production';

let transporter = null;
if (SMTP_HOST && SMTP_USER && SMTP_PASS) {
  try {
    const nodemailer = require('nodemailer');
    transporter = nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_PORT === 465,
      auth: { user: SMTP_USER, pass: SMTP_PASS }
    });
  } catch (e) {
    console.warn('[mail] nodemailer недоступен:', e.message);
  }
}

function provider() {
  if (BREVO) return 'brevo';
  if (RESEND) return 'resend';
  if (transporter) return 'smtp';
  return 'none';
}

function mailStatus() {
  const p = provider();
  return {
    ok: p !== 'none',
    provider: p,
    from: MAIL_FROM || null,
    devFallback: !IS_PROD && p === 'none'
  };
}

/* ---------- письмо ---------- */
function codeEmail(code, minutes) {
  const digits = String(code).split('');
  const cells = digits.map(function (d) {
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
          Код действует <b>${minutes} минут</b>.<br>
          Никому его не передавай — даже друзьям.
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

/* ---------- отправка ---------- */
async function withTimeout(promise, ms) {
  let t;
  const guard = new Promise((_, rej) => { t = setTimeout(() => rej(new Error('Таймаут почтового сервиса')), ms); });
  try { return await Promise.race([promise, guard]); } finally { clearTimeout(t); }
}

async function sendCode(email, code, minutes) {
  const { html, text } = codeEmail(code, minutes);
  const subject = `${code} — код подтверждения «Слушатель»`;
  const p = provider();

  if (p === 'brevo') {
    if (!MAIL_FROM) throw new Error('Не задан MAIL_FROM');
    const res = await withTimeout(fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': BREVO, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sender: { name: FROM_NAME, email: MAIL_FROM },
        to: [{ email }],
        subject, htmlContent: html, textContent: text
      })
    }), 15000);
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error('Brevo ' + res.status + ': ' + body.slice(0, 200));
    }
    return { provider: 'brevo' };
  }

  if (p === 'resend') {
    const res = await withTimeout(fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + RESEND, 'content-type': 'application/json' },
      body: JSON.stringify({
        from: `${FROM_NAME} <${MAIL_FROM || 'onboarding@resend.dev'}>`,
        to: [email], subject, html, text
      })
    }), 15000);
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error('Resend ' + res.status + ': ' + body.slice(0, 200));
    }
    return { provider: 'resend' };
  }

  if (p === 'smtp') {
    await withTimeout(transporter.sendMail({
      from: `"${FROM_NAME}" <${MAIL_FROM || SMTP_USER}>`,
      to: email, subject, text, html
    }), 20000);
    return { provider: 'smtp' };
  }

  // Почта не настроена
  if (!IS_PROD) {
    console.log('\n========================================');
    console.log('  КОД ПОДТВЕРЖДЕНИЯ (почта не настроена)');
    console.log('  Кому:', email);
    console.log('  Код: ', code);
    console.log('========================================\n');
    return { provider: 'console', dev: true };
  }

  throw new Error('Почта не настроена: добавь BREVO_API_KEY и MAIL_FROM в переменные окружения');
}

module.exports = { sendCode, mailStatus, provider };
