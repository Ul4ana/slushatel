/* =========================================
   НАСТРОЙКА ПОЧТЫ «Слушатель»
   Страница встроена прямо в сервер — файл в public не нужен.
   Адрес: /tools/setup.html
   ========================================= */

const fs = require('fs');
const path = require('path');
const bcrypt = require('bcrypt');
const { db } = require('./database');
const mailer = require('./mailer');

const ROOT = __dirname;

const getSetting = (key) => new Promise((resolve) => {
  db.get('SELECT value FROM app_settings WHERE key = ?', [key], (err, row) => {
    resolve(err || !row ? null : row.value);
  });
});

const setSetting = (key, value) => new Promise((resolve, reject) => {
  db.run(
    'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    [key, value],
    (err) => (err ? reject(err) : resolve())
  );
});

const hits = new Map();
function limited(ip, limit, windowMs) {
  const now = Date.now();
  const rec = hits.get(ip);
  if (!rec || now > rec.until) { hits.set(ip, { n: 1, until: now + windowMs }); return true; }
  rec.n++;
  return rec.n <= limit;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of hits) if (now > v.until) hits.delete(k);
}, 5 * 60 * 1000);

const ipOf = (req) => (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || 'unknown';

/* ---------- страница ---------- */
const PAGE = `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<title>Настройка почты — Слушатель</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@500;600&family=Inter:wght@300;400;500;600&display=swap" rel="stylesheet">
<style>
:root{--bg:#242824;--line:rgba(220,216,204,.14);--line2:rgba(220,216,204,.28);
--sage:#5A6A57;--sage-l:#8B9A8B;--sage-xl:#A8BCA8;--glow:#BCCEBC;
--text:#EDEAE5;--text2:#B8B5AE;--text3:#8A8780;--ok:#8FB08F;--warn:#C4A46A;--bad:#D49A9A;
--r-s:14px;--r-m:22px;--r-l:32px;--r-full:9999px}
*{box-sizing:border-box;margin:0;padding:0;-webkit-tap-highlight-color:transparent}
body{font-family:'Inter',system-ui,sans-serif;background:var(--bg);color:var(--text);font-size:15px;line-height:1.65;
min-height:100vh;padding:calc(28px + env(safe-area-inset-top)) 18px calc(40px + env(safe-area-inset-bottom));
display:flex;align-items:flex-start;justify-content:center;-webkit-font-smoothing:antialiased}
.bg{position:fixed;inset:0;z-index:0;overflow:hidden;pointer-events:none}
.bg i{position:absolute;display:block;border-radius:50%;filter:blur(80px);opacity:.4}
.bg i:nth-child(1){width:60vmax;height:60vmax;left:-22vmax;top:-26vmax;background:radial-gradient(circle,#5A6A57 0%,transparent 68%);animation:d1 30s ease-in-out infinite}
.bg i:nth-child(2){width:52vmax;height:52vmax;right:-18vmax;top:10vmax;background:radial-gradient(circle,#8B9A8B 0%,transparent 66%);opacity:.22;animation:d2 38s ease-in-out infinite}
@keyframes d1{0%,100%{transform:translate(0,0) scale(1)}50%{transform:translate(5vmax,4vmax) scale(1.12)}}
@keyframes d2{0%,100%{transform:translate(0,0) scale(1.04)}50%{transform:translate(-4vmax,5vmax) scale(.94)}}
.card{position:relative;z-index:1;width:100%;max-width:520px;background:rgba(44,50,44,.86);
backdrop-filter:blur(20px);-webkit-backdrop-filter:blur(20px);border:1px solid var(--line);
border-radius:var(--r-l);padding:36px 28px 32px;box-shadow:0 26px 70px rgba(0,0,0,.45);
animation:in .6s cubic-bezier(.22,1,.36,1) both}
@keyframes in{from{opacity:0;transform:translateY(16px)}to{opacity:1;transform:none}}
.head{display:flex;align-items:center;gap:14px;margin-bottom:22px}
.head svg{width:54px;height:54px;border-radius:15px;flex:0 0 auto;box-shadow:0 8px 22px rgba(0,0,0,.4)}
h1{font-family:'Cormorant Garamond',serif;font-size:28px;font-weight:600;line-height:1.15}
.head p{font-size:12.5px;color:var(--text3)}
.status{display:flex;align-items:center;gap:10px;padding:14px 18px;margin-bottom:24px;border-radius:var(--r-m);
border:1px solid var(--line);background:rgba(0,0,0,.2);font-size:13.5px}
.status .dot{width:9px;height:9px;border-radius:50%;flex:0 0 auto;background:var(--text3)}
.status.ok .dot{background:var(--ok);box-shadow:0 0 10px rgba(143,176,143,.7)}
.status.bad .dot{background:var(--warn);box-shadow:0 0 10px rgba(196,164,106,.7)}
.status b{color:var(--text);font-weight:600}
.field{margin-bottom:18px}
.field label{display:block;font-size:13px;color:var(--text2);margin-bottom:7px}
.field .hint{font-size:11.5px;color:var(--text3);margin-top:6px;line-height:1.5}
input{width:100%;min-height:50px;padding:14px 18px;border:1.5px solid var(--line);border-radius:var(--r-s);
background:rgba(0,0,0,.26);color:var(--text);font:400 15px/1.3 'Inter',sans-serif;transition:border-color .2s,box-shadow .2s}
input::placeholder{color:var(--text3)}
input:focus{outline:none;border-color:var(--sage-xl);box-shadow:0 0 0 4px rgba(168,188,168,.12)}
input[type=password]{letter-spacing:.1em}
.btn{display:flex;align-items:center;justify-content:center;gap:9px;width:100%;min-height:52px;padding:14px 22px;
border:1px solid transparent;border-radius:var(--r-full);font:500 15px/1 'Inter',sans-serif;letter-spacing:.02em;
cursor:pointer;text-decoration:none;transition:transform .18s cubic-bezier(.34,1.56,.64,1),background-color .2s,border-color .2s}
.btn:active{transform:scale(.975)}
.btn.solid{background:var(--sage-xl);color:#22261F;box-shadow:0 10px 26px rgba(168,188,168,.2)}
.btn.solid:hover{background:var(--glow);transform:translateY(-1px)}
.btn.ghost{background:transparent;border-color:var(--line2);color:var(--sage-xl)}
.btn.ghost:hover{background:rgba(168,188,168,.1);transform:translateY(-1px)}
.btn[disabled]{opacity:.55;pointer-events:none}
.btn:focus-visible{outline:2px solid var(--sage-xl);outline-offset:3px}
.btns{display:flex;flex-direction:column;gap:10px;margin-top:24px}
.msg{margin-top:18px;padding:14px 18px;border-radius:var(--r-s);font-size:13.5px;line-height:1.6;
border:1px solid var(--line);background:rgba(0,0,0,.22);display:none}
.msg.on{display:block}
.msg.ok{border-color:rgba(143,176,143,.45);color:var(--ok)}
.msg.bad{border-color:rgba(212,154,154,.45);color:var(--bad)}
.msg.info{color:var(--text2)}
.msg code{font-family:ui-monospace,Menlo,monospace;font-size:12.5px;color:var(--glow)}
.msg ul{margin:8px 0 0 18px}
.msg li{margin-bottom:3px}
hr{border:none;border-top:1px solid var(--line);margin:28px 0}
h2{font:600 11px/1 'Inter',sans-serif;letter-spacing:.16em;text-transform:uppercase;color:var(--sage-xl);margin-bottom:16px}
.foot{margin-top:26px;font-size:11.5px;line-height:1.6;color:var(--text3);text-align:center}
@media(max-width:420px){.card{padding:28px 20px 26px}h1{font-size:24px}}
@media(prefers-reduced-motion:reduce){*{animation-duration:.001ms!important;transition-duration:.001ms!important}}
</style>
</head>
<body>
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
      </g>
      <circle cx="288" cy="146" r="5" fill="#5A6A57"/>
    </svg>
    <div><h1>Настройка почты</h1><p>Слушатель · подтверждение по коду</p></div>
  </div>

  <div class="status" id="status"><span class="dot"></span><span id="status-text">Проверяем…</span></div>

  <h2>Подключение NotiSend</h2>
  <div class="field">
    <label for="key">API-ключ NotiSend</label>
    <input type="password" id="key" placeholder="вставь ключ из кабинета" autocomplete="off" spellcheck="false">
    <p class="hint">Кабинет NotiSend → Автоматизация → API и SMTP → Параметры подключения. Нажми «Активировать», потом скопируй ключ.</p>
  </div>
  <div class="field">
    <label for="from">Почта отправителя</label>
    <input type="email" id="from" placeholder="твоя-почта@mail.ru" autocomplete="email" inputmode="email">
    <p class="hint">С этого адреса будут приходить коды. Его нужно подтвердить в кабинете NotiSend.</p>
  </div>
  <div class="field">
    <label for="name">Имя отправителя</label>
    <input type="text" id="name" value="Слушатель" maxlength="60">
  </div>
  <hr>
  <div class="field">
    <label for="pass">Пароль владельца</label>
    <input type="password" id="pass" placeholder="придумай пароль для этой страницы" autocomplete="new-password">
    <p class="hint" id="pass-hint">При первой настройке ты задаёшь этот пароль. Потом он будет нужен, чтобы менять настройки. Запомни его.</p>
  </div>
  <div class="btns"><button class="btn solid" id="save">Сохранить настройки</button></div>
  <div class="msg" id="msg" role="status" aria-live="polite"></div>
  <hr>
  <h2>Проверка</h2>
  <div class="field">
    <label for="to">Куда отправить тестовое письмо</label>
    <input type="email" id="to" placeholder="твоя-почта@mail.ru" inputmode="email">
  </div>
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
var $ = function(id){ return document.getElementById(id); };
var msgEl = $('msg');
function say(html, kind){ msgEl.className = 'msg on ' + (kind || 'info'); msgEl.innerHTML = html; }
function hush(){ msgEl.className = 'msg'; }

async function api(url, body){
  var res = await fetch(url, { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body || {}) });
  var data = {}; try { data = await res.json(); } catch(e){}
  return { ok: res.ok, data: data };
}

async function refresh(){
  try {
    var res = await fetch('/api/setup-status', { cache:'no-store' });
    var s = await res.json();
    var box = $('status');
    if (s.configured) {
      box.className = 'status ok';
      $('status-text').innerHTML = 'Почта подключена: <b>' + s.providerName + '</b> · ' + (s.from || '');
    } else {
      box.className = 'status bad';
      $('status-text').innerHTML = 'Почта пока не настроена — вставь ключ ниже';
    }
    if (s.hasOwner) {
      $('pass-hint').textContent = 'Настройки уже защищены паролем. Введи его, чтобы изменить или протестировать.';
      $('pass').placeholder = 'твой пароль владельца';
      $('key').placeholder = 'оставь пустым, чтобы не менять';
    }
    if (s.from) { $('from').value = s.from; $('to').value = s.from; }
    if (s.fromName) $('name').value = s.fromName;
  } catch(e) {
    $('status').className = 'status bad';
    $('status-text').textContent = 'Сервер не отвечает. Обнови страницу через минуту.';
  }
}

$('save').addEventListener('click', async function(){
  var b = this; hush();
  if (!$('pass').value || $('pass').value.length < 6) { say('Пароль владельца — не короче 6 символов.', 'bad'); return; }
  b.disabled = true; b.textContent = 'Сохраняем…';
  var r = await api('/api/setup-mail', {
    password: $('pass').value,
    notisendKey: $('key').value.trim(),
    from: $('from').value.trim(),
    fromName: $('name').value.trim() || 'Слушатель'
  });
  b.disabled = false; b.textContent = 'Сохранить настройки';
  if (!r.ok) { say(r.data.error || 'Не удалось сохранить.', 'bad'); return; }
  $('key').value = '';
  say('Сохранено. Провайдер: <b>' + r.data.status.providerName + '</b>', 'ok');
  refresh();
});

$('test').addEventListener('click', async function(){
  var b = this; hush();
  if (!$('to').value.trim()) { say('Укажи почту, куда отправить тест.', 'bad'); return; }
  b.disabled = true; b.textContent = 'Отправляем…';
  var r = await api('/api/setup-test', { password: $('pass').value, to: $('to').value.trim() });
  b.disabled = false; b.textContent = 'Отправить тестовое письмо';
  if (!r.ok) { say(r.data.error || 'Письмо не отправилось.', 'bad'); return; }
  if (r.data.devCode) say('Почта не настроена, поэтому код показан здесь: <code>' + r.data.devCode + '</code>', 'info');
  else say('Письмо ушло через <b>' + r.data.provider + '</b>. Проверь входящие и «Спам».', 'ok');
});

$('balance').addEventListener('click', async function(){
  var b = this; hush();
  b.disabled = true; b.textContent = 'Спрашиваем…';
  var r = await api('/api/setup-balance', { password: $('pass').value });
  b.disabled = false; b.textContent = 'Показать остаток на тарифе';
  if (!r.ok) { say(r.data.error || 'Не удалось получить баланс.', 'bad'); return; }
  if (r.data.tariff) say('Подписчиков доступно: <b>' + r.data.tariff.subscribers.available + '</b> из ' + r.data.tariff.subscribers.total + '<br>Писем-кредитов: ' + r.data.tariff.credits, 'info');
  else if (r.data.error) say(r.data.error, 'bad');
  else say(r.data.info || 'Данных нет.', 'info');
});

$('diag').addEventListener('click', async function(){
  var b = this; hush();
  b.disabled = true; b.textContent = 'Смотрим…';
  try {
    var res = await fetch('/api/diag', { cache:'no-store' });
    var d = await res.json();
    var html = 'Проверено файлов: <b>' + d.filesOk + '</b> из ' + d.filesTotal;
    if (d.missing.length) html += '<br><br>Не найдено:<ul><li>' + d.missing.join('</li><li>') + '</li></ul>';
    else html += '<br>Все файлы на месте.';
    html += '<br><br>Поле почты в форме: <b>' + (d.hasEmailField ? 'да' : 'НЕТ — замени index.html') + '</b>';
    html += '<br>Экран кода: <b>' + (d.hasVerifyScreen ? 'да' : 'НЕТ — замени index.html') + '</b>';
    html += '<br>Логика кода в auth.js: <b>' + (d.hasVerifyLogic ? 'да' : 'НЕТ — замени auth.js') + '</b>';
    html += '<br>Колонка email в базе: <b>' + (d.hasEmailColumn ? 'да' : 'НЕТ — замени database.js') + '</b>';
    html += '<br>Почта: <b>' + d.mail.providerName + '</b>';
    say(html, d.missing.length || !d.hasEmailField || !d.hasVerifyLogic || !d.hasEmailColumn ? 'bad' : 'ok');
  } catch(e) {
    say('Диагностика недоступна: ' + e.message, 'bad');
  }
  b.disabled = false; b.textContent = 'Диагностика: чего не хватает';
});

refresh();
})();
</script>
</body>
</html>`;

/* ---------- маршруты ---------- */
module.exports = function setupRoutes(app) {
  const sendPage = (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.type('html').send(PAGE);
  };

  ['/tools/setup.html', '/tools/setup', '/setup.html', '/setup'].forEach((p) => app.get(p, sendPage));

  app.get('/api/setup-status', async (req, res) => {
    await mailer.ensureTable();
    const owner = await getSetting('owner_password_hash');
    const s = mailer.mailStatus();
    res.set('Cache-Control', 'no-store');
    res.json({
      hasOwner: !!owner,
      configured: s.ok,
      provider: s.provider,
      providerName: s.providerName,
      from: s.from,
      fromName: s.fromName,
      lockedByEnv: s.source === 'env'
    });
  });

  /* --- диагностика проекта --- */
  app.get('/api/diag', async (req, res) => {
    const need = [
      'server.js', 'database.js', 'mailer.js', 'setup-routes.js',
      'public/index.html', 'public/manifest.json', 'public/service-worker.js', 'public/offline.html',
      'public/css/style.css', 'public/css/wake.css',
      'public/js/app.js', 'public/js/auth.js', 'public/js/avatar.js',
      'public/js/listener.js', 'public/js/chat.js', 'public/js/boot.js', 'public/js/pwa.js',
      'public/icons/icon.svg'
    ];
    const missing = need.filter((f) => !fs.existsSync(path.join(ROOT, f)));

    const readSafe = (f) => {
      try { return fs.readFileSync(path.join(ROOT, f), 'utf8'); } catch (e) { return ''; }
    };
    const html = readSafe('public/index.html');
    const auth = readSafe('public/js/auth.js');

    const cols = await new Promise((resolve) => {
      db.all('PRAGMA table_info(users)', (err, rows) => resolve(err || !rows ? [] : rows.map((r) => r.name)));
    });

    await mailer.ensureTable();
    res.set('Cache-Control', 'no-store');
    res.json({
      filesTotal: need.length,
      filesOk: need.length - missing.length,
      missing,
      hasEmailField: html.includes('id="reg-email"'),
      hasVerifyScreen: html.includes('id="verify-screen"'),
      hasVerifyLogic: auth.includes('verify-email'),
      hasEmailColumn: cols.includes('email'),
      hasEmailVerifiedColumn: cols.includes('email_verified'),
      mail: mailer.mailStatus(),
      setupRoutes: true,
      node: process.version
    });
  });

  app.post('/api/setup-mail', async (req, res) => {
    if (!limited('setup:' + ipOf(req), 15, 10 * 60 * 1000)) {
      return res.status(429).json({ error: 'Слишком много попыток. Подожди 10 минут.' });
    }
    const password = String(req.body.password || '');
    const notisendKey = String(req.body.notisendKey || '').trim();
    const from = String(req.body.from || '').trim().toLowerCase();
    const fromName = String(req.body.fromName || 'Слушатель').trim() || 'Слушатель';

    if (password.length < 6) return res.status(400).json({ error: 'Пароль владельца — не короче 6 символов.' });

    await mailer.ensureTable();
    const ownerHash = await getSetting('owner_password_hash');

    if (ownerHash) {
      const ok = await bcrypt.compare(password, ownerHash);
      if (!ok) return res.status(403).json({ error: 'Неверный пароль владельца.' });
    } else {
      if (!notisendKey) return res.status(400).json({ error: 'Вставь API-ключ NotiSend.' });
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(from)) return res.status(400).json({ error: 'Проверь адрес отправителя.' });
      await setSetting('owner_password_hash', await bcrypt.hash(password, 12));
    }

    try {
      if (notisendKey) await setSetting('notisend_api_key', notisendKey);
      if (from) await setSetting('mail_from', from);
      await setSetting('mail_from_name', fromName);
      const status = await mailer.reload();
      console.log('[mail] настройки обновлены:', status.provider, status.from);
      res.json({ saved: true, status });
    } catch (e) {
      res.status(500).json({ error: 'Не удалось сохранить настройки: ' + e.message });
    }
  });

  app.post('/api/setup-test', async (req, res) => {
    if (!limited('setuptest:' + ipOf(req), 8, 10 * 60 * 1000)) {
      return res.status(429).json({ error: 'Слишком часто. Подожди немного.' });
    }
    const password = String(req.body.password || '');
    const to = String(req.body.to || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(to)) {
      return res.status(400).json({ error: 'Укажи, куда отправить тестовое письмо.' });
    }

    await mailer.ensureTable();
    const ownerHash = await getSetting('owner_password_hash');
    if (ownerHash) {
      const ok = await bcrypt.compare(password, ownerHash);
      if (!ok) return res.status(403).json({ error: 'Неверный пароль владельца.' });
    }

    const code = String(Math.floor(100000 + Math.random() * 900000));
    try {
      const info = await mailer.sendCode(to, code, 15);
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
    await mailer.ensureTable();
    const ownerHash = await getSetting('owner_password_hash');
    if (ownerHash) {
      const ok = await bcrypt.compare(password, ownerHash);
      if (!ok) return res.status(403).json({ error: 'Неверный пароль владельца.' });
    }
    const b = await mailer.mailBalance();
    res.json(b || { info: 'Баланс доступен только для NotiSend' });
  });
};
