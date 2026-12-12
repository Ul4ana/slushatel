#!/usr/bin/env node
'use strict';

/* =========================================
   ДОКТОР ПРОЕКТА «Слушатель»
   Проверяет, что всё на месте и запустится.
   Запуск: npm run doctor
   С проверкой живого сервера: npm run live -- https://slushatel.onrender.com
   ========================================= */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PUB = path.join(ROOT, 'public');

const C = {
  ok: '\x1b[32m', warn: '\x1b[33m', bad: '\x1b[31m',
  dim: '\x1b[90m', bold: '\x1b[1m', cyan: '\x1b[36m', reset: '\x1b[0m'
};

let fails = 0;
let warns = 0;

const out = (s = '') => process.stdout.write(s + '\n');
const ok = (m) => out(`  ${C.ok}✔${C.reset} ${m}`);
const warn = (m) => { warns++; out(`  ${C.warn}!${C.reset} ${m}`); };
const bad = (m) => { fails++; out(`  ${C.bad}✘${C.reset} ${m}`); };
const head = (m) => out(`\n${C.bold}${C.cyan}${m}${C.reset}`);
const hint = (m) => out(`    ${C.dim}${m}${C.reset}`);

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));

function section(name, fn) {
  head(name);
  try { fn(); } catch (e) { bad(`${name}: ${e.message}`); }
}

/* ---------- 1. Окружение ---------- */
section('1. Окружение', () => {
  const major = Number(process.versions.node.split('.')[0]);
  const minor = Number(process.versions.node.split('.')[1]);
  if (major > 18 || (major === 18 && minor >= 17)) ok(`Node.js ${process.versions.node}`);
  else bad(`Node.js ${process.versions.node} — нужен 18.17 или новее`);

  if (exists('.env')) ok('.env найден');
  else warn('.env нет — для локального запуска: cp .env.example .env');

  if (exists('.gitignore')) {
    const gi = read('.gitignore');
    if (gi.includes('node_modules')) ok('.gitignore исключает node_modules');
    else warn('.gitignore не исключает node_modules');
    if (gi.includes('.env')) ok('.gitignore исключает .env');
    else bad('.gitignore НЕ исключает .env — секрет уедет в GitHub');
  } else bad('.gitignore отсутствует');
});

/* ---------- 2. Зависимости ---------- */
section('2. Зависимости', () => {
  const pkg = JSON.parse(read('package.json'));
  const deps = Object.keys(pkg.dependencies || {});
  let missing = 0;
  deps.forEach((d) => {
    try { require.resolve(d, { paths: [ROOT] }); } catch { missing++; bad(`не установлена: ${d}`); }
  });
  if (!missing) ok(`все ${deps.length} зависимостей установлены`);
  else hint('лечится командой: npm install');

  ['start', 'dev', 'doctor'].forEach((s) => {
    if (pkg.scripts && pkg.scripts[s]) ok(`npm run ${s}`);
    else bad(`в package.json нет скрипта ${s}`);
  });
});

/* ---------- 3. Файлы ---------- */
const FILES = [
  'server.js', 'database.js', 'package.json', 'render.yaml',
  'public/index.html', 'public/offline.html', 'public/manifest.json',
  'public/service-worker.js',
  'public/css/style.css', 'public/css/wake.css',
  'public/js/boot.js', 'public/js/app.js', 'public/js/auth.js',
  'public/js/avatar.js', 'public/js/listener.js', 'public/js/chat.js'
];

section('3. Файлы проекта', () => {
  FILES.forEach((f) => {
    if (!exists(f)) return bad(`нет файла: ${f}`);
    const size = fs.statSync(path.join(ROOT, f)).size;
    if (size < 40) bad(`${f} почти пустой (${size} байт)`);
    else ok(`${f} ${C.dim}${(size / 1024).toFixed(1)} КБ${C.reset}`);
  });
});

/* ---------- 4. Синтаксис сервера ---------- */
section('4. Синтаксис серверных файлов', () => {
  ['server.js', 'database.js', 'scripts/doctor.js'].forEach((f) => {
    if (!exists(f)) return;
    try {
      execFileSync(process.execPath, ['--check', path.join(ROOT, f)], { stdio: 'pipe' });
      ok(`${f} — синтаксис корректен`);
    } catch (e) {
      bad(`${f} — синтаксическая ошибка`);
      hint(String(e.stderr || e.message).split('\n').slice(0, 4).join(' '));
    }
  });
});

/* ---------- 5. Модули браузера ---------- */
const EXPORTS = {
  'public/js/auth.js': ['initAuth'],
  'public/js/avatar.js': ['initAvatar'],
  'public/js/listener.js': ['initCourse', 'initTest'],
  'public/js/chat.js': ['initChat', 'initProfile'],
  'public/js/app.js': ['getToken', 'getCurrentUser', 'setCurrentUser', 'showScreen', 'updateUserHeader', 'renderAvatar']
};

section('5. Модули браузера и импорты', () => {
  Object.entries(EXPORTS).forEach(([file, names]) => {
    if (!exists(file)) return;
    const src = read(file);
    names.forEach((n) => {
      const re = new RegExp(`export\\s+(async\\s+)?function\\s+${n}\\b|export\\s*\\{[^}]*\\b${n}\\b`);
      if (re.test(src)) ok(`${path.basename(file)} → ${n}()`);
      else bad(`${file} не экспортирует ${n}() — приложение упадёт при старте`);
    });
  });

  const appSrc = exists('public/js/app.js') ? read('public/js/app.js') : '';
  ['initAuth', 'initAvatar', 'initCourse', 'initChat', 'initProfile'].forEach((fn) => {
    if (!appSrc.includes(fn)) return bad(`app.js не вызывает ${fn}()`);
    const imported = new RegExp(`import\\s*\\{[^}]*\\b${fn}\\b[^}]*\\}\\s*from`).test(appSrc);
    if (imported) ok(`app.js импортирует ${fn}()`);
    else bad(`app.js вызывает ${fn}(), но НЕ импортирует её → "is not defined"`);
  });

  const jsDir = path.join(PUB, 'js');
  if (fs.existsSync(jsDir)) {
    fs.readdirSync(jsDir).filter((f) => f.endsWith('.js')).forEach((f) => {
      const src = fs.readFileSync(path.join(jsDir, f), 'utf8');
      const re = /from\s+['"]\.\/([\w.-]+\.js)['"]/g;
      let m;
      while ((m = re.exec(src))) {
        if (fs.existsSync(path.join(jsDir, m[1]))) ok(`${f} → ${m[1]}`);
        else bad(`${f} импортирует несуществующий ${m[1]}`);
      }
    });
  }
});

/* ---------- 6. HTML ↔ JS контракт ---------- */
const IDS = [
  'auth-screen', 'main-screen', 'course-screen', 'test-screen', 'chat-screen', 'profile-screen',
  'login-form', 'register-form', 'login-nick', 'login-pass', 'show-register',
  'reg-nick', 'reg-age', 'reg-gender', 'reg-pass',
  'avatar-selector', 'avatar-customizer', 'avatar-bg', 'avatar-content', 'avatar-preview',
  'logout-btn', 'theme-toggle', 'user-avatar-header', 'user-nick-header',
  'drawer', 'drawer-overlay', 'drawer-toggle', 'drawer-close-btn',
  'drawer-avatar', 'drawer-nick', 'drawer-date', 'drawer-badge',
  'listener-status', 'stop-listening', 'storyteller-panel', 'pref-gender',
  'min-age', 'max-age', 'find-listener', 'start-course', 'open-profile',
  'course-content', 'test-content',
  'end-session-btn', 'chat-partner', 'report-btn', 'chat-messages',
  'sos-btn', 'message-input', 'send-msg', 'audio-controls', 'toggle-mic', 'remote-audio',
  'back-to-main', 'profile-avatar', 'profile-form', 'prof-nick', 'prof-age', 'prof-gender', 'donate-btn',
  'modal-overlay', 'modal-content', 'modal-title', 'modal-body', 'modal-actions', 'modal-close-btn',
  'splash-screen', 'install-prompt', 'install-btn', 'install-dismiss',
  'wake', 'wake-sound', 'wake-retry', 'wake-enter', 'wake-call', 'wake-elapsed', 'wake-status'
];

section('6. HTML ↔ JavaScript: все элементы на месте', () => {
  if (!exists('public/index.html')) return bad('index.html отсутствует — проверять нечего');
  const html = read('public/index.html');
  const missing = IDS.filter((id) => !new RegExp(`id=["']${id}["']`).test(html));
  if (!missing.length) ok(`все ${IDS.length} обязательных id найдены`);
  else missing.forEach((id) => bad(`в index.html нет id="${id}"`));

  const typeBtns = (html.match(/class="[^"]*avatar-type-btn/g) || []).length;
  if (typeBtns >= 3) ok(`переключателей аватара: ${typeBtns}`);
  else bad(`переключателей аватара ${typeBtns}, нужно 3`);

  const items = (html.match(/class="[^"]*drawer-item/g) || []).length;
  if (items >= 5) ok(`пунктов бокового меню: ${items}`);
  else bad(`пунктов меню ${items}, нужно 5`);

  if (/defer\s+src="\/socket\.io\/socket\.io\.js"|src="\/socket\.io\/socket\.io\.js"\s+defer/.test(html)) {
    ok('socket.io подключён с defer — экран пробуждения отрисуется сразу');
  } else {
    bad('socket.io без defer — блокирует отрисовку, экран пробуждения не появится');
  }

  if (html.includes('/css/wake.css')) ok('wake.css подключён');
  else bad('wake.css не подключён в index.html');

  if (html.includes('/js/boot.js')) ok('boot.js подключён');
  else bad('boot.js не подключён в index.html');
});

/* ---------- 7. PWA ---------- */
section('7. PWA: манифест и service worker', () => {
  if (exists('public/manifest.json')) {
    try {
      const mf = JSON.parse(read('public/manifest.json'));
      ['name', 'short_name', 'start_url', 'display', 'icons'].forEach((k) => {
        if (mf[k]) ok(`manifest.${k}`);
        else bad(`manifest.json: нет поля ${k}`);
      });
      if (mf.display === 'standalone' || mf.display === 'fullscreen') ok('режим приложения (без адресной строки)');
      else warn(`display="${mf.display}" — приложение будет открываться как вкладка`);
      const sizes = (mf.icons || []).map((i) => i.sizes);
      if (sizes.includes('192x192') && sizes.includes('512x512')) ok('иконки 192 и 512 — установка разрешена');
      else bad('нужны иконки 192x192 и 512x512, иначе Chrome не предложит установку');
    } catch (e) { bad(`manifest.json битый: ${e.message}`); }
  }

  if (exists('public/service-worker.js')) {
    const sw = read('public/service-worker.js');
    const m = sw.match(/CACHE_NAME\s*=\s*['"]([^'"]+)['"]/);
    if (m) ok(`кэш ${m[1]}`);
    else bad('service-worker.js: не найден CACHE_NAME');

    const shell = sw.match(/const SHELL\s*=\s*\[([\s\S]*?)\]/);
    if (shell) {
      const urls = shell[1].match(/'[^']+'|"[^"]+"/g) || [];
      let broken = 0;
      urls.forEach((q) => {
        const u = q.slice(1, -1);
        const rel = u === '/' ? 'public/index.html' : 'public' + u;
        if (!exists(rel)) { broken++; bad(`SW кэширует отсутствующий файл: ${u}`); }
      });
      if (!broken) ok(`все ${urls.length} файлов оболочки существуют`);
    } else warn('SW: не найден список SHELL');

    if (sw.includes('/api/')) ok('SW не кэширует API — данные всегда свежие');
    else warn('SW не исключает /api/ — возможны устаревшие ответы');
  }
});

/* ---------- 8. База данных ---------- */
const TABLES = ['users', 'sessions', 'messages', 'ratings', 'reports', 'reported_sessions', 'banned_users', 'test_questions', 'bad_words'];

function dbCheck() {
  return new Promise((resolve) => {
    head('8. База данных');
    let sqlite3;
    try { sqlite3 = require('sqlite3'); } catch { bad('sqlite3 не установлен — npm install'); return resolve(); }

    const file = path.join(ROOT, 'database.sqlite');
    const fresh = !fs.existsSync(file);
    const db = new sqlite3.Database(file, (err) => {
      if (err) { bad(`не открывается database.sqlite: ${err.message}`); return resolve(); }
      if (fresh) warn('database.sqlite создана сейчас — таблицы появятся после первого npm start');
      else ok(`database.sqlite ${C.dim}${(fs.statSync(file).size / 1024).toFixed(0)} КБ${C.reset}`);

      db.all("SELECT name FROM sqlite_master WHERE type='table'", (e, rows) => {
        if (e) { bad(`чтение схемы: ${e.message}`); db.close(); return resolve(); }
        const have = rows.map((r) => r.name);
        const absent = TABLES.filter((t) => !have.includes(t));
        if (!absent.length) ok(`все ${TABLES.length} таблиц на месте`);
        else absent.forEach((t) => warn(`таблицы ${t} пока нет — создастся при npm start`));

        db.get('SELECT COUNT(*) AS n FROM test_questions', (e2, r2) => {
          if (!e2 && r2) {
            if (r2.n >= 7) ok(`вопросов теста: ${r2.n}`);
            else warn(`вопросов теста ${r2.n} — заполнится при первом старте`);
          }
          db.get('SELECT COUNT(*) AS n FROM bad_words', (e3, r3) => {
            if (!e3 && r3) {
              if (r3.n > 0) ok(`слов в фильтре: ${r3.n}`);
              else warn('фильтр слов пуст — заполнится при первом старте');
            }
            db.get('SELECT COUNT(*) AS n FROM users', (e4, r4) => {
              if (!e4 && r4) ok(`пользователей в базе: ${r4.n}`);
              db.close(() => resolve());
            });
          });
        });
      });
    });
  });
}

/* ---------- 9. Живой сервер ---------- */
async function liveCheck(url) {
  head('9. Живой сервер');
  const base = url.replace(/\/+$/, '');
  hint(base);
  const t0 = Date.now();
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 95000);
    const res = await fetch(base + '/api/health', { signal: ctrl.signal, cache: 'no-store' });
    clearTimeout(timer);
    const ms = Date.now() - t0;
    if (!res.ok) { bad(`HTTP ${res.status} за ${ms} мс`); return; }
    const data = await res.json();
    if (data.ok) ok(`сервер ответил за ${ms} мс, работает ${data.uptime} с`);
    else bad('сервер ответил, но ok !== true');
    if (ms > 15000) warn(`подъём занял ${(ms / 1000).toFixed(0)} с — сервер спал. Проверь PUBLIC_URL / RENDER_EXTERNAL_URL`);
    else ok('сервер не спал — keep-alive работает');
  } catch (e) {
    bad(`не доступен: ${e.name === 'AbortError' ? 'таймаут 95 с' : e.message}`);
  }
}

/* ---------- Итог ---------- */
(async function main() {
  out(`\n${C.bold}  🩺 Доктор проекта «Слушатель»${C.reset}`);
  out(`${C.dim}  ${ROOT}${C.reset}`);

  await dbCheck();

  const args = process.argv.slice(2);
  const i = args.indexOf('--live');
  if (i !== -1) {
    const url = args[i + 1] || process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL;
    if (url && url.startsWith('http')) await liveCheck(url);
    else warn('не задан адрес: npm run live -- https://твой-адрес.onrender.com');
  }

  head('Итог');
  if (!fails && !warns) {
    ok('всё чисто. Запускай: npm start');
  } else if (!fails) {
    warn(`${warns} предупреждений — запускаться будет`);
    hint('npm start');
  } else {
    bad(`${fails} ошибок, ${warns} предупреждений`);
    hint('исправь красные строки выше и снова: npm run doctor');
  }
  out('');
  process.exit(fails ? 1 : 0);
})();
