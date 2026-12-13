require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');
const { ExpressPeerServer } = require('peer');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const cors = require('cors');
const { db, hashString } = require('./database');
const { sendCode, mailStatus } = require('./mailer');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });
const peerServer = ExpressPeerServer(server, { path: '/peerjs' });

const STARTED_AT = Date.now();
const JWT_SECRET = process.env.JWT_SECRET || 'supersecretkey_slushatel_2026';
const CODE_TTL = Math.max(3, Number(process.env.CODE_TTL_MINUTES || 15)) * 60 * 1000;
const RESEND_COOLDOWN = 60 * 1000;
const MAX_ATTEMPTS = 5;
const IS_PROD = process.env.NODE_ENV === 'production';

app.set('trust proxy', 1);
app.use(cors());
app.use(express.json({ limit: '1mb' }));

/* ===== здоровье ===== */
app.get('/api/health', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, awake: true, uptime: Math.round((Date.now() - STARTED_AT) / 1000), ts: Date.now() });
});
app.get('/api/ping', (req, res) => { res.set('Cache-Control', 'no-store'); res.type('text').send('pong'); });
app.get('/api/mail-status', (req, res) => { res.set('Cache-Control', 'no-store'); res.json(mailStatus()); });

app.use(express.static('public', {
  setHeaders(res, filePath) {
    if (/service-worker\.js$/.test(filePath) || /\.html$/.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
  }
}));
app.use('/peerjs', peerServer);
app.get('/sw.js', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'public/service-worker.js'));
});

/* ===== утилиты ===== */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[a-zA-Zа-яА-Я]{2,}$/;
const NICK_RE = /^[a-zA-Zа-яА-ЯёЁ0-9_]{3,20}$/;
const normEmail = (e) => String(e || '').trim().toLowerCase();
const newCode = () => String(crypto.randomInt(100000, 1000000));
const codeHash = (code, email) => hashString(code + '|' + email);

const ipHits = new Map();
function rateLimit(key, limit, windowMs) {
  const now = Date.now();
  const rec = ipHits.get(key);
  if (!rec || now > rec.until) { ipHits.set(key, { n: 1, until: now + windowMs }); return true; }
  rec.n++;
  return rec.n <= limit;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of ipHits) if (now > v.until) ipHits.delete(k);
}, 5 * 60 * 1000);

const clientIp = (req) => (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || 'unknown';

const authenticate = (req, res, next) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Нет токена' });
  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) return res.status(403).json({ error: 'Неверный токен' });
    req.user = user;
    next();
  });
});

const publicUser = (u) => ({
  id: u.id, nickname: u.nickname, age: u.age, gender: u.gender,
  avatar_type: u.avatar_type, avatar_bg_color: u.avatar_bg_color,
  avatar_content: u.avatar_content, is_listener: !!u.is_listener,
  email: u.email || null, email_verified: !!u.email_verified, created_at: u.created_at
});

const signToken = (u) => jwt.sign({ id: u.id, nickname: u.nickname }, JWT_SECRET, { expiresIn: '24h' });

/* ===== валидация ника ===== */
app.post('/api/validate-nickname', (req, res) => {
  const nickname = String(req.body.nickname || '');
  if (!NICK_RE.test(nickname)) return res.json({ valid: false });
  db.all('SELECT word FROM bad_words', (err, rows) => {
    const lower = nickname.toLowerCase();
    const bad = (rows || []).some((r) => lower.includes(r.word));
    res.json({ valid: !bad });
  });
});

/* ===== ШАГ 1: регистрация → письмо с кодом ===== */
app.post('/api/register', async (req, res) => {
  const ip = clientIp(req);
  if (!rateLimit('reg:' + ip, 6, 15 * 60 * 1000)) {
    return res.status(429).json({ error: 'Слишком много попыток. Подожди 15 минут.' });
  }

  const { nickname, password, age, gender, avatar_type, avatar_bg_color, avatar_content, fingerprint } = req.body;
  const email = normEmail(req.body.email);

  if (!EMAIL_RE.test(email) || email.length > 254) {
    return res.status(400).json({ error: 'Проверь адрес почты — кажется, в нём опечатка.' });
  }
  if (!NICK_RE.test(String(nickname || ''))) {
    return res.status(400).json({ error: 'Никнейм: 3–20 символов, буквы, цифры и _' });
  }
  if (!password || String(password).length < 6) {
    return res.status(400).json({ error: 'Пароль должен быть не короче 6 символов.' });
  }
  const ageNum = parseInt(age, 10);
  if (!(ageNum >= 11 && ageNum <= 19)) {
    return res.status(400).json({ error: 'Возраст должен быть от 11 до 19 лет.' });
  }

  const fpHash = hashString(fingerprint || '');

  db.get('SELECT id FROM banned_users WHERE fingerprint_hash = ?', [fpHash], async (e0, banned) => {
    if (banned) return res.status(403).json({ error: 'Регистрация с этого устройства невозможна.' });

    db.get('SELECT id, email_verified FROM users WHERE email = ?', [email], async (e1, byEmail) => {
      if (byEmail && byEmail.email_verified) {
        return res.status(400).json({ error: 'Эта почта уже используется. Попробуй войти.' });
      }
      db.get('SELECT id FROM users WHERE nickname = ?', [nickname], async (e2, byNick) => {
        if (byNick) return res.status(400).json({ error: 'Пожалуйста, выбери другой никнейм.' });

        try {
          const password_hash = await bcrypt.hash(String(password), 12);
          const payload = JSON.stringify({
            nickname, password_hash, age: ageNum, gender,
            avatar_type, avatar_bg_color, avatar_content, fingerprint_hash: fpHash
          });
          const code = newCode();
          const expires = Date.now() + CODE_TTL;

          db.run(
            `INSERT INTO pending_registrations (email, nickname, payload, code_hash, expires_at, attempts, resend_after)
             VALUES (?, ?, ?, ?, ?, 0, ?)
             ON CONFLICT(email) DO UPDATE SET
               nickname=excluded.nickname, payload=excluded.payload, code_hash=excluded.code_hash,
               expires_at=excluded.expires_at, attempts=0, resend_after=excluded.resend_after`,
            [email, nickname, payload, codeHash(code, email), expires, Date.now() + RESEND_COOLDOWN],
            async function (err3) {
              if (err3) return res.status(500).json({ error: 'Не удалось сохранить заявку.' });
              try {
                const info = await sendCode(email, code, Math.round(CODE_TTL / 60000));
                const body = {
                  needVerification: true,
                  email,
                  expiresIn: Math.round(CODE_TTL / 1000),
                  resendIn: Math.round(RESEND_COOLDOWN / 1000),
                  provider: info.provider
                };
                if (info.dev) body.devCode = code;
                res.json(body);
              } catch (err) {
                console.error('[mail]', err.message);
                res.status(503).json({ error: 'Не удалось отправить письмо. ' + (IS_PROD ? 'Попробуй чуть позже.' : 'Проверь настройки почты в .env') });
              }
            }
          );
        } catch (err) {
          res.status(500).json({ error: 'Ошибка при подготовке регистрации.' });
        }
      });
    });
  });
});

/* ===== ШАГ 2: ввод кода → аккаунт ===== */
app.post('/api/verify-email', (req, res) => {
  const ip = clientIp(req);
  if (!rateLimit('verify:' + ip, 30, 15 * 60 * 1000)) {
    return res.status(429).json({ error: 'Слишком много попыток. Подожди немного.' });
  }

  const email = normEmail(req.body.email);
  const code = String(req.body.code || '').replace(/\D/g, '');
  if (code.length !== 6) return res.status(400).json({ error: 'Код состоит из 6 цифр.' });

  db.get('SELECT * FROM pending_registrations WHERE email = ?', [email], (err, row) => {
    if (!row) return res.status(400).json({ error: 'Заявка не найдена или устарела. Начни регистрацию заново.', expired: true });
    if (Date.now() > row.expires_at) {
      db.run('DELETE FROM pending_registrations WHERE id = ?', [row.id]);
      return res.status(400).json({ error: 'Код истёк. Отправим новый.', expired: true });
    }
    if (row.attempts >= MAX_ATTEMPTS) {
      db.run('DELETE FROM pending_registrations WHERE id = ?', [row.id]);
      return res.status(400).json({ error: 'Слишком много неверных попыток. Начни заново.', expired: true });
    }
    if (codeHash(code, email) !== row.code_hash) {
      db.run('UPDATE pending_registrations SET attempts = attempts + 1 WHERE id = ?', [row.id]);
      const left = MAX_ATTEMPTS - (row.attempts + 1);
      return res.status(400).json({ error: `Код не подошёл. Осталось попыток: ${left}.`, attemptsLeft: left });
    }

    let p;
    try { p = JSON.parse(row.payload); } catch { return res.status(400).json({ error: 'Заявка повреждена. Начни заново.', expired: true }); }

    db.run(
      `INSERT INTO users (nickname, password_hash, age, gender, avatar_type, avatar_bg_color, avatar_content, fingerprint_hash, email, email_verified)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [p.nickname, p.password_hash, p.age, p.gender, p.avatar_type, p.avatar_bg_color, p.avatar_content, p.fingerprint_hash, email],
      function (err2) {
        if (err2) {
          const msg = /UNIQUE/i.test(err2.message)
            ? 'Этот никнейм или почта уже заняты. Попробуй войти.'
            : 'Не удалось создать аккаунт.';
          return res.status(400).json({ error: msg });
        }
        const id = this.lastID;
        db.run('DELETE FROM pending_registrations WHERE id = ?', [row.id]);
        db.get('SELECT * FROM users WHERE id = ?', [id], (e3, user) => {
          db.run('UPDATE users SET is_online = 1 WHERE id = ?', [id]);
          res.json({ token: signToken(user), user: publicUser(user), verified: true });
        });
      }
    );
  });
});

/* ===== повторная отправка ===== */
app.post('/api/resend-code', (req, res) => {
  const ip = clientIp(req);
  if (!rateLimit('resend:' + ip, 8, 15 * 60 * 1000)) {
    return res.status(429).json({ error: 'Слишком часто. Подожди несколько минут.' });
  }
  const email = normEmail(req.body.email);

  db.get('SELECT * FROM pending_registrations WHERE email = ?', [email], async (err, row) => {
    if (!row) return res.status(400).json({ error: 'Заявка устарела. Начни регистрацию заново.', expired: true });
    const wait = row.resend_after - Date.now();
    if (wait > 0) return res.status(429).json({ error: `Новый код можно отправить через ${Math.ceil(wait / 1000)} с.`, retryIn: Math.ceil(wait / 1000) });

    const code = newCode();
    const expires = Date.now() + CODE_TTL;
    db.run(
      'UPDATE pending_registrations SET code_hash=?, expires_at=?, attempts=0, resend_after=? WHERE id=?',
      [codeHash(code, email), expires, Date.now() + RESEND_COOLDOWN, row.id],
      async function (e2) {
        if (e2) return res.status(500).json({ error: 'Не удалось обновить код.' });
        try {
          const info = await sendCode(email, code, Math.round(CODE_TTL / 60000));
          const body = { sent: true, expiresIn: Math.round(CODE_TTL / 1000), resendIn: Math.round(RESEND_COOLDOWN / 1000) };
          if (info.dev) body.devCode = code;
          res.json(body);
        } catch (e) {
          console.error('[mail]', e.message);
          res.status(503).json({ error: 'Письмо не отправилось. Попробуй ещё раз через минуту.' });
        }
      }
    );
  });
});

/* ===== вход: никнейм ИЛИ почта ===== */
app.post('/api/login', (req, res) => {
  const ip = clientIp(req);
  if (!rateLimit('login:' + ip, 20, 10 * 60 * 1000)) {
    return res.status(429).json({ error: 'Слишком много попыток входа. Подожди 10 минут.' });
  }

  const login = String(req.body.nickname || req.body.login || '').trim();
  const password = String(req.body.password || '');
  const fingerprint = req.body.fingerprint;
  if (!login || !password) return res.status(400).json({ error: 'Заполни оба поля.' });

  const asEmail = normEmail(login);
  db.get('SELECT * FROM users WHERE nickname = ? OR email = ?', [login, asEmail], async (err, user) => {
    if (!user) return res.status(400).json({ error: 'Неверные данные' });
    if (user.is_banned) return res.status(403).json({ error: 'Аккаунт заблокирован.' });

    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) return res.status(400).json({ error: 'Неверные данные' });

    // Почта есть, но не подтверждена → отправляем код
    if (user.email && !user.email_verified) {
      const email = normEmail(user.email);
      const code = newCode();
      const payload = JSON.stringify({
        nickname: user.nickname, password_hash: user.password_hash, age: user.age, gender: user.gender,
        avatar_type: user.avatar_type, avatar_bg_color: user.avatar_bg_color,
        avatar_content: user.avatar_content, fingerprint_hash: user.fingerprint_hash
      });
      db.run(
        `INSERT INTO pending_registrations (email, nickname, payload, code_hash, expires_at, attempts, resend_after)
         VALUES (?, ?, ?, ?, ?, 0, ?)
         ON CONFLICT(email) DO UPDATE SET code_hash=excluded.code_hash, expires_at=excluded.expires_at,
           attempts=0, resend_after=excluded.resend_after`,
        [email, user.nickname, payload, codeHash(code, email), Date.now() + CODE_TTL, Date.now() + RESEND_COOLDOWN],
        async function () {
          try {
            const info = await sendCode(email, code, Math.round(CODE_TTL / 60000));
            const body = {
              needVerification: true, email,
              expiresIn: Math.round(CODE_TTL / 1000),
              resendIn: Math.round(RESEND_COOLDOWN / 1000),
              existingAccount: true
            };
            if (info.dev) body.devCode = code;
            res.json(body);
          } catch (e) {
            res.status(503).json({ error: 'Не удалось отправить код на почту. Попробуй позже.' });
          }
        }
      );
      return;
    }

    const fpHash = hashString(fingerprint || '');
    db.run('UPDATE users SET fingerprint_hash = ?, is_online = 1 WHERE id = ?', [fpHash, user.id]);
    res.json({ token: signToken(user), user: publicUser(user) });
  });
});

/* ===== профиль ===== */
app.get('/api/profile', authenticate, (req, res) => {
  db.get('SELECT * FROM users WHERE id = ?', [req.user.id], (err, user) => {
    if (!user) return res.status(404).json({ error: 'Пользователь не найден' });
    res.json(publicUser(user));
  });
});

app.put('/api/profile', authenticate, (req, res) => {
  const { nickname, age, gender, avatar_type, avatar_bg_color, avatar_content } = req.body;
  const ageNum = parseInt(age, 10);
  if (!(ageNum >= 11 && ageNum <= 19)) return res.status(400).json({ error: 'Недопустимый возраст' });
  db.run(
    'UPDATE users SET nickname=?, age=?, gender=?, avatar_type=?, avatar_bg_color=?, avatar_content=? WHERE id=?',
    [nickname, ageNum, gender, avatar_type, avatar_bg_color, avatar_content, req.user.id],
    function (err) {
      if (err) return res.status(400).json({ error: 'Ошибка обновления' });
      res.json({ success: true });
    }
  );
});

/* ===== курс и тест ===== */
app.get('/api/questions', authenticate, (req, res) => {
  db.all('SELECT id, question_text, option_a, option_b, option_c, option_d, related_step FROM test_questions ORDER BY RANDOM() LIMIT 7',
    (err, rows) => res.json(rows || []));
});

app.post('/api/check-test', authenticate, (req, res) => {
  const answers = req.body.answers || {};
  const qIds = Object.keys(answers);
  if (!qIds.length) return res.json({ passed: false, score: 0, wrongStep: 1 });
  let correct = 0, wrongStep = null;
  const ph = qIds.map(() => '?').join(',');
  db.all(`SELECT id, correct_option, related_step FROM test_questions WHERE id IN (${ph})`, qIds, (err, rows) => {
    (rows || []).forEach((r) => {
      if (answers[r.id] === r.correct_option) correct++;
      else wrongStep = r.related_step;
    });
    if (correct >= 6) {
      db.run('UPDATE users SET is_listener = 1 WHERE id = ?', [req.user.id]);
      res.json({ passed: true, score: correct });
    } else res.json({ passed: false, score: correct, wrongStep });
  });
});

app.get('/api/online-listeners', authenticate, (req, res) => {
  const { prefGender, minAge, maxAge } = req.query;
  if (maxAge - minAge > 4) return res.status(400).json({ error: 'Разница возрастов не более 4 лет' });
  let q = `SELECT id, nickname, age, gender, avatar_type, avatar_bg_color, avatar_content FROM users
           WHERE is_online=1 AND is_listener=1 AND is_busy=0 AND is_banned=0 AND is_shadow_banned=0 AND id != ?`;
  const params = [req.user.id];
  if (prefGender && prefGender !== 'Любой' && prefGender !== 'Не указывать') { q += ' AND gender = ?'; params.push(prefGender); }
  q += ' AND age >= ? AND age <= ?';
  params.push(minAge, maxAge);
  db.all(q, params, (err, rows) => res.json(rows || []));
});

/* ===== SOCKET.IO (без изменений) ===== */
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

/* ===== keep-alive ===== */
const PUBLIC_URL = process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL;
if (PUBLIC_URL) {
  const target = PUBLIC_URL.replace(/\/+$/, '') + '/api/health';
  const keepAlive = () => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 9000);
    fetch(target, { signal: ctrl.signal, cache: 'no-store' })
      .then(() => console.log('[keep-alive] бодрствуем'))
      .catch(() => {})
      .finally(() => clearTimeout(t));
  };
  setTimeout(keepAlive, 20000);
  setInterval(keepAlive, 10 * 60 * 1000);
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  const m = mailStatus();
  console.log(`Server running on port ${PORT}`);
  console.log('[mail] провайдер:', m.provider, '| от кого:', m.from || 'не задан');
  if (!m.ok && !m.devFallback) console.warn('[mail] ВНИМАНИЕ: почта не настроена, регистрация не сможет отправлять коды');
});

process.on('SIGTERM', () => { io.close(); server.close(() => process.exit(0)); });
require('./setup-routes')(app);
