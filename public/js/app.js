/* =========================================================
   СЛУШАТЕЛЬ — главный модуль приложения
   Полная версия с кнопками регистрации и восстановления
   ========================================================= */
'use strict';

import { initAuth } from './auth.js';
import { initAvatar } from './avatar.js';
import { initListener } from './listener.js';
import { initChat } from './chat.js';

// ---------- Глобальные переменные ----------
let socket = null;
let currentUser = null;
let token = localStorage.getItem('slushatel_token') || null;

export function getSocket() { return socket; }
export function getCurrentUser() { return currentUser; }
export function getToken() { return token; }
export function setToken(t) { token = t; if (t) localStorage.setItem('slushatel_token', t); else localStorage.removeItem('slushatel_token'); }

// ---------- Утилиты ----------
function $(id) { return document.getElementById(id); }
function showScreen(name) {
  ['auth-screen','verify-screen','main-screen','course-screen','test-screen','chat-screen','profile-screen'].forEach(s => {
    const el = $(s);
    if (el) el.classList.toggle('active', s === name);
  });
}
export function showModal(title, body, actions) {
  const overlay = $('modal-overlay'), content = $('modal-content'), titleEl = $('modal-title'), bodyEl = $('modal-body'), actEl = $('modal-actions');
  if (!overlay || !content) return;
  titleEl.textContent = title;
  bodyEl.innerHTML = body;
  actEl.innerHTML = '';
  (actions || []).forEach(a => {
    const b = document.createElement('button');
    b.className = a.class || 'btn-secondary';
    b.textContent = a.text;
    b.onclick = a.action;
    actEl.appendChild(b);
  });
  overlay.classList.remove('hidden');
}
export function closeModal() { const o = $('modal-overlay'); if (o) o.classList.add('hidden'); }

// ---------- Инициализация сокета ----------
function connectSocket() {
  if (typeof io === 'undefined') { console.error('[socket] io не загружен'); return; }
  socket = io({ transports: ['websocket'], reconnectionAttempts: Infinity, reconnectionDelay: 1000 });
  socket.on('connect', () => {
    console.log('[socket] connected');
    if (currentUser && currentUser.id) socket.emit('user-online', currentUser.id);
  });
  socket.on('disconnect', () => console.warn('[socket] disconnected'));
  socket.on('connect_error', (e) => console.error('[socket] error:', e.message));
}

// ---------- Загрузка профиля ----------
async function loadProfile() {
  if (!token) return false;
  try {
    const res = await fetch('/api/profile', { headers: { Authorization: 'Bearer ' + token } });
    if (!res.ok) { setToken(null); return false; }
    currentUser = await res.json();
    updateUIWithUser(currentUser);
    return true;
  } catch (e) {
    console.error('[profile]', e);
    return false;
  }
}

function updateUIWithUser(u) {
  // Никнейм в шапке
  const hn = $('user-nick-header');
  if (hn) hn.textContent = u.nickname;
  
  // Аватар в шапке
  const ha = $('user-avatar-header');
  if (ha && typeof renderAvatar === 'function') renderAvatar(ha, u);
  
  // Профиль в меню
  const dn = $('drawer-nick');
  if (dn) dn.textContent = u.nickname;
  const da = $('drawer-avatar');
  if (da && typeof renderAvatar === 'function') renderAvatar(da, u);
  
  // Бейдж слушателя
  const dbadge = $('drawer-badge');
  if (dbadge) dbadge.classList.toggle('hidden', !u.is_listener);
  
  // Дата регистрации
  const dd = $('drawer-date');
  if (dd && u.created_at) {
    try { dd.textContent = 'С нами с ' + new Date(u.created_at).toLocaleDateString('ru-RU'); } catch(e){}
  }
}

// ---------- Выход ----------
function logout() {
  setToken(null);
  currentUser = null;
  if (socket) { socket.disconnect(); socket = null; }
  showScreen('auth-screen');
  location.reload();
}

// ---------- Привязка событий формы входа/регистрации ----------
function bindForms() {
  // Кнопка "Создать"
  const showRegBtn = $('show-register');
  if (showRegBtn) {
    showRegBtn.addEventListener('click', () => {
      const lf = $('login-form'), rf = $('register-form');
      if (lf) lf.classList.add('hidden');
      if (rf) rf.classList.remove('hidden');
    });
    showRegBtn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        const lf = $('login-form'), rf = $('register-form');
        if (lf) lf.classList.add('hidden');
        if (rf) rf.classList.remove('hidden');
      }
    });
  }

  // Кнопка "Войти" (форма логина)
  const loginForm = $('login-form');
  if (loginForm) {
    loginForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const nickInput = $('login-nick'), passInput = $('login-pass');
      const nickname = nickInput ? nickInput.value.trim() : '';
      const password = passInput ? passInput.value : '';
      if (!nickname || !password) { alert('Заполни оба поля.'); return; }
      
      try {
        const res = await fetch('/api/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ nickname, password })
        });
        const data = await res.json();
        
        if (!res.ok) {
          alert(data.error || 'Неверные данные');
          return;
        }
        
        if (data.needVerification) {
          // Показываем экран кода
          window.__pendingEmail = data.email;
          window.__existingAccount = true;
          showScreen('verify-screen');
          const veLabel = $('verify-email-label');
          if (veLabel) veLabel.textContent = data.email;
          const vh = $('verify-hint');
          if (vh) vh.textContent = 'Код отправлен повторно для подтверждения.';
          return;
        }
        
        setToken(data.token);
        currentUser = data.user;
        updateUIWithUser(currentUser);
        connectSocket();
        showScreen('main-screen');
      } catch (err) {
        alert('Ошибка соединения: ' + err.message);
      }
    });
  }

  // Форма регистрации
  const regForm = $('register-form');
  if (regForm) {
    regForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fields = {
        nickname: $('reg-nick')?.value.trim(),
        email: $('reg-email')?.value.trim(),
        age: parseInt($('reg-age')?.value, 10),
        gender: $('reg-gender')?.value,
        password: $('reg-pass')?.value,
        avatar_type: document.querySelector('.avatar-type-btn.active')?.dataset.type || 'auto',
        avatar_bg_color: $('avatar-bg')?.value || '0',
        avatar_content: $('avatar-content')?.value || ''
      };
      
      if (!fields.nickname || !fields.email || isNaN(fields.age) || !fields.gender || !fields.password) {
        alert('Заполни все поля.');
        return;
      }
      if (fields.password.length < 6) { alert('Пароль не короче 6 символов.'); return; }
      if (fields.age < 11 || fields.age > 19) { alert('Возраст от 11 до 19 лет.'); return; }
      
      try {
        const res = await fetch('/api/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(fields)
        });
        const data = await res.json();
        
        if (!res.ok) {
          alert(data.error || 'Ошибка регистрации');
          return;
        }
        
        if (data.needVerification) {
          window.__pendingEmail = data.email;
          window.__existingAccount = false;
          showScreen('verify-screen');
          const veLabel = $('verify-email-label');
          if (veLabel) veLabel.textContent = data.email;
          
          // Таймер жизни кода
          let remaining = data.expiresIn || 900;
          const lifeEl = $('verify-life');
          const interval = setInterval(() => {
            remaining--;
            if (lifeEl) lifeEl.textContent = 'Код действует ещё ' + Math.floor(remaining / 60) + ':' + String(remaining % 60).padStart(2, '0');
            if (remaining <= 0) clearInterval(interval);
          }, 1000);
          
          // Dev fallback
          if (data.devCode) {
            const devEl = $('verify-dev');
            if (devEl) { devEl.textContent = 'Dev-код: ' + data.devCode; devEl.classList.remove('hidden'); }
          }
        }
      } catch (err) {
        alert('Ошибка сети: ' + err.message);
      }
    });
  }

  // Экран проверки кода
  const verifySubmit = $('verify-submit');
  if (verifySubmit) {
    verifySubmit.addEventListener('click', async () => {
      const cells = Array.from(document.querySelectorAll('.code-cell')).map(c => c.value.replace(/\D/g, '')).join('');
      if (cells.length !== 6) { alert('Введи код из 6 цифр.'); return; }
      
      const email = window.__pendingEmail;
      if (!email) { alert('Нет почты для подтверждения.'); return; }
      
      try {
        const res = await fetch('/api/verify-email', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, code: cells })
        });
        const data = await res.json();
        
        if (!res.ok) {
          alert(data.error || 'Код неверный или истёк.');
          return;
        }
        
        setToken(data.token);
        currentUser = data.user;
        updateUIWithUser(currentUser);
        connectSocket();
        showScreen('main-screen');
      } catch (err) {
        alert('Ошибка: ' + err.message);
      }
    });
  }

  const verifyResend = $('verify-resend');
  if (verifyResend) {
    verifyResend.addEventListener('click', async () => {
      const email = window.__pendingEmail;
      if (!email) return;
      try {
        const res = await fetch('/api/resend-code', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email })
        });
        const data = await res.json();
        if (res.ok) alert('Новый код отправлен!');
        else alert(data.error || 'Не удалось отправить.');
      } catch (e) { alert('Ошибка: ' + e.message); }
    });
  }

  const verifyBack = $('verify-back');
  if (verifyBack) {
    verifyBack.addEventListener('click', () => {
      showScreen('auth-screen');
      const rf = $('register-form');
      if (rf) rf.classList.remove('hidden');
    });
  }

  // Кнопка выхода
  const logoutBtn = $('logout-btn');
  if (logoutBtn) logoutBtn.addEventListener('click', logout);

  // Меню (бургер)
  const drawerToggle = $('drawer-toggle');
  const drawer = $('drawer');
  const drawerOverlay = $('drawer-overlay');
  const drawerClose = $('drawer-close-btn');
  
  function openDrawer() {
    if (drawer) drawer.classList.remove('hidden');
    if (drawerOverlay) drawerOverlay.classList.remove('hidden');
  }
  function closeDrawer() {
    if (drawer) drawer.classList.add('hidden');
    if (drawerOverlay) drawerOverlay.classList.add('hidden');
  }
  
  if (drawerToggle) drawerToggle.addEventListener('click', openDrawer);
  if (drawerClose) drawerClose.addEventListener('click', closeDrawer);
  if (drawerOverlay) drawerOverlay.addEventListener('click', closeDrawer);
  
  // Пункты меню -> модалки
  document.querySelectorAll('.drawer-item').forEach(item => {
    item.addEventListener('click', () => {
      const modalType = item.dataset.modal;
      closeDrawer();
      if (modalType === 'profile') {
        showScreen('profile-screen');
      } else if (modalType === 'settings') {
        showModal('Настройки', '<p>Тема оформления:</p><button id="theme-switch-modal" class="btn-secondary">Переключить</button>', [
          { text: 'Закрыть', class: 'btn-text', action: closeModal }
        ]);
        setTimeout(() => {
          const tsb = $('theme-switch-modal');
          if (tsb) tsb.addEventListener('click', toggleTheme);
        }, 50);
      } else if (modalType === 'donate') {
        showModal('Поддержать проект', '<p>Проект делается волонтёрами. Любая помощь важна.</p><div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:12px;">' +
          '<button class="btn-primary donate-amt" data-amt="50">50 ₽</button>' +
          '<button class="btn-primary donate-amt" data-amt="100">100 ₽</button>' +
          '<button class="btn-primary donate-amt" data-amt="300">300 ₽</button>' +
          '<button class="btn-primary donate-amt" data-amt="500">500 ₽</button></div>' +
          '<p style="font-size:12px;color:#8A8780;margin-top:10px;">Реквизиты появятся после согласования с модераторами проекта.</p>', [
          { text: 'Закрыть', class: 'btn-text', action: closeModal }
        ]);
      } else if (modalType === 'rules') {
        showModal('Правила безопасности', '<ul style="line-height:1.8;padding-left:20px;">' +
          '<li>Никогда не передавай личные данные (телефон, адрес, школу).</li>' +
          '<li>Если собеседник ведёт себя агрессивно или домогается — используй кнопку «Пожаловаться».</li>' +
          '<li>При упоминании самоповреждения система автоматически предложит горячую линию.</li>' +
          '<li>Мы не храним переписку дольше срока сессии.</li></ul>', [
          { text: 'Закрыть', class: 'btn-text', action: closeModal }
        ]);
      } else if (modalType === 'about') {
        showModal('О проекте', '<p>«Слушатель» — анонимное пространство для подростков 11–19 лет, где можно выговориться и быть услышанным.</p>' +
          '<p style="margin-top:10px;">Проект создан как социальная инициатива. Мы не заменяем психологов и врачей.</p>' +
          '<p style="margin-top:10px;"><b>Экстренная помощь:</b> 8-800-2000-122 (бесплатно, круглосуточно).</p>', [
          { text: 'Закрыть', class: 'btn-text', action: closeModal }
        ]);
      }
    });
  });

  // Тема
  const themeToggle = $('theme-toggle');
  if (themeToggle) themeToggle.addEventListener('click', toggleTheme);
}

function toggleTheme() {
  const root = document.documentElement;
  const isDark = root.getAttribute('data-theme') === 'dark';
  root.setAttribute('data-theme', isDark ? 'light' : 'dark');
  localStorage.setItem('slushatel_theme', isDark ? 'light' : 'dark');
}

// ---------- Главный вход ----------
document.addEventListener('DOMContentLoaded', async () => {
  // Применяем тему
  const savedTheme = localStorage.getItem('slushatel_theme') || 'light';
  document.documentElement.setAttribute('data-theme', savedTheme);

  // Пробуем войти по токену
  const loggedIn = await loadProfile();
  
  if (loggedIn) {
    connectSocket();
    showScreen('main-screen');
  } else {
    showScreen('auth-screen');
  }

  // Привязываем формы ПОСЛЕ загрузки DOM
  bindForms();

  // Инициализация других модулей
  if (initAuth) initAuth();
  if (initAvatar) initAvatar();
  if (initListener) initListener();
  if (initChat) initChat();

  // Удаляем splash
  const splash = $('splash-screen');
  if (splash) setTimeout(() => splash.style.display = 'none', 800);
});

// Экспорт для использования в других файлах
export { socket, currentUser, token };
