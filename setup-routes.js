/* =========================================
   НАСТРОЙКА ПОЧТЫ ЧЕРЕЗ ВЕБ-СТРАНИЦУ
   Открывается по адресу /setup.html
   Защищена паролем владельца.
   ========================================= */

const bcrypt = require('bcrypt');
const { db } = require('./database');
const mailer = require('./mailer');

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

module.exports = function setupRoutes(app) {
  /* --- текущее состояние --- */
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

  /* --- сохранение настроек --- */
  app.post('/api/setup-mail', async (req, res) => {
    if (!limited('setup:' + ipOf(req), 15, 10 * 60 * 1000)) {
      return res.status(429).json({ error: 'Слишком много попыток. Подожди 10 минут.' });
    }

    const password = String(req.body.password || '');
    const notisendKey = String(req.body.notisendKey || '').trim();
    const from = String(req.body.from || '').trim().toLowerCase();
    const fromName = String(req.body.fromName || 'Слушатель').trim() || 'Слушатель';

    if (password.length < 6) {
      return res.status(400).json({ error: 'Пароль владельца — не короче 6 символов.' });
    }

    await mailer.ensureTable();
    const ownerHash = await getSetting('owner_password_hash');

    if (ownerHash) {
      const ok = await bcrypt.compare(password, ownerHash);
      if (!ok) return res.status(403).json({ error: 'Неверный пароль владельца.' });
    } else {
      if (!notisendKey) return res.status(400).json({ error: 'Вставь API-ключ NotiSend.' });
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(from)) {
        return res.status(400).json({ error: 'Проверь адрес отправителя.' });
      }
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

  /* --- тестовое письмо --- */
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

  /* --- сколько осталось на тарифе --- */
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
