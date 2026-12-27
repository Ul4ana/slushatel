// ==========================================
// УПРАВЛЕНИЕ ТЕМОЙ
// ==========================================
const themeToggleBtn = document.getElementById('theme-toggle');
const iconSun = themeToggleBtn?.querySelector('.icon-sun');
const iconMoon = themeToggleBtn?.querySelector('.icon-moon');

function applyTheme(theme) {
  document.body.classList.add('theme-color-transition');
  if (theme === 'dark') {
    document.documentElement.setAttribute('data-theme', 'dark');
    iconSun?.classList.add('hidden');
    iconMoon?.classList.remove('hidden');
  } else {
    document.documentElement.removeAttribute('data-theme');
    iconSun?.classList.remove('hidden');
    iconMoon?.classList.add('hidden');
  }
  localStorage.setItem('theme', theme);
  setTimeout(() => document.body.classList.remove('theme-color-transition'), 450);
}

function initTheme() {
  const savedTheme = localStorage.getItem('theme');
  if (savedTheme) {
    applyTheme(savedTheme);
  } else {
    applyTheme(window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  }
}

themeToggleBtn?.addEventListener('click', () => {
  const currentTheme = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  applyTheme(currentTheme === 'dark' ? 'light' : 'dark');
});

window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
  if (!localStorage.getItem('theme')) applyTheme(e.matches ? 'dark' : 'light');
});

initTheme();

// ==========================================
// ИМПОРТЫ
// ==========================================
import { initAuth } from './auth.js';
import { initAvatar } from './avatar.js';
import { initCourse } from './listener.js';
import { initChat, initProfile } from './chat.js';

const socket = io();

export function getToken() { return localStorage.getItem('token'); }
export function getCurrentUser() {
  const userStr = localStorage.getItem('currentUser');
  return userStr ? JSON.parse(userStr) : null;
}
export function setCurrentUser(user) { localStorage.setItem('currentUser', JSON.stringify(user)); }

let currentUser = getCurrentUser();
let token = getToken();

if (token) {
  fetch('/api/profile', { headers: { 'Authorization': `Bearer ${token}` } })
    .then(res => res.ok ? res.json() : Promise.reject())
    .then(user => {
      currentUser = user;
      setCurrentUser(user);
      showScreen('main-screen');
      updateUserHeader();
      updateDrawerProfile(user);
      socket.emit('user-online', user.id);
    })
    .catch(() => {
      localStorage.removeItem('token');
      localStorage.removeItem('currentUser');
      showScreen('auth-screen');
    });
} else {
  showScreen('auth-screen');
}

export function showScreen(id) {
  document.querySelectorAll('.screen').forEach(s => {
    s.classList.remove('active');
    s.classList.add('hidden');
  });
  const target = document.getElementById(id);
  if (target) {
    target.classList.remove('hidden');
    target.classList.add('active');
  }
}

export function updateUserHeader() {
  currentUser = getCurrentUser();
  if (!currentUser) return;
  const nickEl = document.getElementById('user-nick-header');
  if (nickEl) nickEl.textContent = currentUser.nickname;
  renderAvatar(currentUser, 'user-avatar-header');
}

export function renderAvatar(user, elementId) {
  const el = document.getElementById(elementId);
  if (!el) return;
  el.style.backgroundColor = user.avatar_bg_color;
  el.style.color = isDark(user.avatar_bg_color) ? '#F5F5F5' : '#2C2C2C';
  el.textContent = user.avatar_content;
}

function isDark(color) {
  return ['#7B7167', '#5E6E5E', '#8B9A8B'].includes(color);
}

export { socket };

// ==========================================
// ЛОГИКА DRAWER (БОКОВОЕ МЕНЮ)
// ==========================================
const drawer = document.getElementById('drawer');
const drawerOverlay = document.getElementById('drawer-overlay');
const drawerToggle = document.getElementById('drawer-toggle');
const drawerCloseBtn = document.getElementById('drawer-close-btn');
let isDrawerOpen = false;

function openDrawer() {
  isDrawerOpen = true;
  drawer.classList.remove('hidden');
  drawerOverlay.classList.remove('hidden');
  drawerToggle.classList.add('active');
  document.body.style.overflow = 'hidden';
}

function closeDrawer() {
  isDrawerOpen = false;
  drawer.classList.add('hidden');
  drawerOverlay.classList.add('hidden');
  drawerToggle.classList.remove('active');
  document.body.style.overflow = '';
}

drawerToggle?.addEventListener('click', () => isDrawerOpen ? closeDrawer() : openDrawer());
drawerCloseBtn?.addEventListener('click', closeDrawer);
drawerOverlay?.addEventListener('click', closeDrawer);

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && isDrawerOpen) closeDrawer();
});

let touchStartX = 0;
let touchEndX = 0;
document.addEventListener('touchstart', (e) => { touchStartX = e.changedTouches[0].screenX; }, { passive: true });
document.addEventListener('touchend', (e) => { touchEndX = e.changedTouches[0].screenX; handleSwipe(); }, { passive: true });

function handleSwipe() {
  const swipeDistance = touchEndX - touchStartX;
  if (touchStartX < 30 && swipeDistance > 60 && !isDrawerOpen) openDrawer();
  if (swipeDistance < -60 && isDrawerOpen) closeDrawer();
}

export function updateDrawerProfile(user) {
  if (!user) return;
  renderAvatar(user, 'drawer-avatar');
  document.getElementById('drawer-nick').textContent = user.nickname || 'Пользователь';
  
  if (user.created_at) {
    const date = new Date(user.created_at);
    const formattedDate = date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
    document.getElementById('drawer-date').textContent = `С нами с ${formattedDate}`;
  }
  
  const badge = document.getElementById('drawer-badge');
  if (user.is_listener) badge.classList.remove('hidden');
  else badge.classList.add('hidden');
}

// ==========================================
// МОДАЛЬНЫЕ ОКНА
// ==========================================
const modalOverlay = document.getElementById('modal-overlay');
const modalTitle = document.getElementById('modal-title');
const modalBody = document.getElementById('modal-body');
const modalActions = document.getElementById('modal-actions');
const modalCloseBtn = document.getElementById('modal-close-btn');

function openModal(title, bodyHTML, actionsHTML = '') {
  modalTitle.textContent = title;
  modalBody.innerHTML = bodyHTML;
  modalActions.innerHTML = actionsHTML;
  modalOverlay.classList.remove('hidden');
  closeDrawer();
}

function closeModal() {
  modalOverlay.classList.add('hidden');
}

modalCloseBtn?.addEventListener('click', closeModal);
modalOverlay?.addEventListener('click', (e) => {
  if (e.target === modalOverlay) closeModal();
});

document.querySelectorAll('.drawer-item').forEach(item => {
  item.addEventListener('click', () => {
    const type = item.dataset.modal;
    const user = getCurrentUser() || {};
    
    if (type === 'profile') {
      const realNick = user.nickname || 'Пользователь';
      const date = user.created_at ? new Date(user.created_at).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' }) : 'Неизвестно';
      
      openModal('Мой профиль', `
        <div style="text-align: center; margin-bottom: 24px;">
          <div id="modal-profile-avatar" class="avatar-large" style="margin: 0 auto 20px;"></div>
          <h3 style="font-family: 'Cormorant Garamond', serif; font-size: 32px; font-weight: 600; text-align: center; margin-bottom: 8px;">${realNick}</h3>
          ${user.is_listener ? '<span class="drawer-badge">Слушатель ✓</span>' : ''}
        </div>
        <div style="display: flex; flex-direction: column; gap: 16px; font-size: 15px; text-align: center; color: var(--text-secondary);">
          <div><strong style="color: var(--text-primary);">Возраст:</strong> ${user.age || '—'} лет</div>
          <div><strong style="color: var(--text-primary);">Пол:</strong> ${user.gender || '—'}</div>
          <div><strong style="color: var(--text-primary);">Дата регистрации:</strong> ${date}</div>
        </div>
      `, `<button class="btn-primary" onclick="document.getElementById('modal-overlay').classList.add('hidden')" style="max-width: 200px; margin: 0 auto;">Закрыть</button>`);
      
      setTimeout(() => renderAvatar(user, 'modal-profile-avatar'), 50);
    }
    
    else if (type === 'settings') {
      openModal('Настройки', `
        <div style="display: flex; flex-direction: column; gap: 20px; align-items: center;">
          <p style="margin-bottom: 8px; font-weight: 500; color: var(--text-primary);">Тема оформления</p>
          <div style="display: flex; gap: 12px; width: 100%;">
            <button class="btn-secondary" style="flex: 1;" onclick="applyTheme('light')">Светлая</button>
            <button class="btn-secondary" style="flex: 1;" onclick="applyTheme('dark')">Тёмная</button>
          </div>
          <hr class="divider" style="width: 100%;">
          <p style="font-size: 14px; color: var(--text-muted); line-height: 1.6;">
            Чтобы изменить аватар, никнейм или пароль, используй раздел «Мой профиль» в главном меню приложения.
          </p>
        </div>
      `, `<button class="btn-danger" onclick="localStorage.removeItem('token'); localStorage.removeItem('currentUser'); window.location.reload();" style="max-width: 240px; margin: 0 auto;">Выйти из аккаунта</button>`);
    }
    
    else if (type === 'donate') {
      openModal('Поддержать проект', `
        <h4>Спасибо, что ты здесь</h4>
        <p>Приложение "Слушатель" бесплатно навсегда. Но если оно тебе помогло — ты можешь помочь ему жить дальше. Это не обязательно. Это просто благодарность.</p>
        <div class="modal-actions-grid">
          <button class="btn-primary">50 ₽</button>
          <button class="btn-primary">100 ₽</button>
          <button class="btn-primary">300 ₽</button>
          <button class="btn-primary">500 ₽</button>
        </div>
        <p class="modal-small-text">Платёжный модуль появится позже. Пока что ты можешь просто сказать спасибо — этого достаточно 🤍</p>
      `, `<button class="btn-secondary" onclick="document.getElementById('modal-overlay').classList.add('hidden')" style="max-width: 200px; margin: 0 auto;">Понятно</button>`);
    }
    
    else if (type === 'rules') {
      openModal('Правила и безопасность', `
        <div style="display: flex; flex-direction: column; gap: 16px; text-align: center;">
          <p>🌿 <strong>Не осуждай.</strong> Каждое чувство имеет право на существование.</p>
          <p>👂 <strong>Не перебивай.</strong> Дай человеку выговориться полностью.</p>
          <p>🚫 <strong>Не давай советов.</strong> Твоя задача — слышать, а не решать проблемы.</p>
          <p>🔒 <strong>Конфиденциальность.</strong> Всё, что сказано здесь, остаётся здесь.</p>
          <p>⚠️ <strong>Безопасность.</strong> Ты не психолог. При упоминании самоповреждения мягко предложи горячую линию.</p>
        </div>
      `, `<button class="btn-primary modal-sos-btn" onclick="window.open('tel:88002000122')">📞 Позвонить: 8-800-2000-122</button>`);
    }
    
    // ТЕКСТ "О ПРОЕКТЕ" — ТОЧНО НА МЕСТЕ
    else if (type === 'about') {
      openModal('О проекте', `
        <div style="text-align: left; line-height: 1.8; font-size: 15px;">
          <p style="margin-bottom: 20px;">
            <strong>«Слушатель»</strong> — это анонимное пространство, где подростки могут выговориться, а другие подростки — просто быть рядом и слушать.
          </p>
          <p style="margin-bottom: 20px;">
            Идея родилась не в кабинете и не из учебника. Она родилась из понимания: в нашем Ленинском районе слишком много тех, кто остаётся один со своей болью. К психологу идти страшно — осудят. К родителям — не поймут. К друзьям — а вдруг растрепают. А телефон всегда под рукой.
          </p>
          <p style="margin-bottom: 24px;">
            Здесь нет советов, нет оценок, нет осуждения. Здесь есть только человек, который прошёл короткий курс, чтобы научиться главному — слушать. Без перебивания. Без «всё будет хорошо». Без «а вот у меня было хуже». Просто быть рядом.
          </p>
          
          <hr class="divider" style="margin: 28px 0;">
          
          <div style="text-align: center; margin-bottom: 24px;">
            <p style="font-weight: 600; color: var(--text-primary); margin-bottom: 8px;">Автор проекта:</p>
            <p style="margin-bottom: 4px;">Медведева Ульяна,</p>
            <p style="margin-bottom: 4px;">ученица 9 класса,</p>
            <p>Ленинский район, г. Новосибирск, 2026 год.</p>
          </div>
        </div>
      `, `
        <p style="font-size: 11px; color: var(--text-muted); line-height: 1.5; text-align: left; margin-bottom: 16px; padding: 12px; background-color: var(--bg-secondary); border-radius: var(--radius-sm);">
          Приложение «Слушатель» создано как социальный подростковый проект и не является медицинской или психотерапевтической услугой. Оно не заменяет консультацию квалифицированного психолога, психотерапевта или врача. В случае острого кризисного состояния, угрозы жизни или здоровью — немедленно обратитесь за профессиональной помощью по телефону доверия: <strong>8-800-2000-122</strong> (бесплатно, круглосуточно, анонимно) или по единому номеру экстренных служб <strong>112</strong>.
        </p>
        <button class="btn-primary" onclick="document.getElementById('modal-overlay').classList.add('hidden')" style="max-width: 200px; margin: 0 auto;">Закрыть</button>
      `);
    }
  });
});

// Инициализация всех модулей
document.addEventListener('DOMContentLoaded', () => {
  initAuth();
  initAvatar();
  initCourse();
  initChat();
  initProfile();
});
// ==========================================
// PWA: SPLASH SCREEN
// ==========================================
window.addEventListener('load', () => {
  const splash = document.getElementById('splash-screen');
  // Минимум 1.5 секунды показа splash
  setTimeout(() => {
    splash.classList.add('fade-out');
    setTimeout(() => splash.remove(), 600);
  }, 1500);
});

// ==========================================
// PWA: РЕГИСТРАЦИЯ SERVICE WORKER
// ==========================================
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/service-worker.js')
      .then((reg) => console.log('✅ Service Worker зарегистрирован'))
      .catch((err) => console.log('❌ Ошибка SW:', err));
  });
}

// ==========================================
// PWA: КНОПКА УСТАНОВКИ ПРИЛОЖЕНИЯ
// ==========================================
let deferredPrompt;
const installPromptEl = document.getElementById('install-prompt');
const installBtn = document.getElementById('install-btn');
const installDismiss = document.getElementById('install-dismiss');

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredPrompt = e;
  
  // Показываем кнопку установки, если пользователь ещё не отказался
  if (!localStorage.getItem('install-dismissed')) {
    installPromptEl.classList.remove('hidden');
  }
});

installBtn?.addEventListener('click', async () => {
  if (!deferredPrompt) return;
  deferredPrompt.prompt();
  const { outcome } = await deferredPrompt.userChoice;
  console.log(`Пользователь ${outcome === 'accepted' ? 'установил' : 'отклонил'} приложение`);
  deferredPrompt = null;
  installPromptEl.classList.add('hidden');
});

installDismiss?.addEventListener('click', () => {
  installPromptEl.classList.add('hidden');
  localStorage.setItem('install-dismissed', 'true');
});

// ==========================================
// ВИБРООТКЛИК (HAPTIC FEEDBACK)
// ==========================================
function vibrate(pattern = 10) {
  if ('vibrate' in navigator) {
    navigator.vibrate(pattern);
  }
}

// Добавляем вибрацию ко всем кнопкам
document.addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (btn) vibrate(8);
});

// ==========================================
// PWA: ОБРАБОТКА ДЕЙСТВИЙ ИЗ ШОРТКАТОВ
// ==========================================
window.addEventListener('DOMContentLoaded', () => {
  const urlParams = new URLSearchParams(window.location.search);
  const action = urlParams.get('action');
  
  if (action === 'find' && getCurrentUser()) {
    showScreen('main-screen');
    setTimeout(() => {
      document.getElementById('find-listener')?.scrollIntoView({ behavior: 'smooth' });
    }, 500);
  }
});
/* ==========================================
   НИКНЕЙМ ВМЕСТО СЛОВА «НИКНЕЙМ»
   ========================================== */
function applyUserNick() {
  const u = getCurrentUser();
  const nick = u && u.nickname ? u.nickname : '';
  if (!nick) return;

  const drawerNick = document.getElementById('drawer-nick');
  if (drawerNick) drawerNick.textContent = nick;

  const headerNick = document.getElementById('user-nick-header');
  if (headerNick) headerNick.textContent = nick;
}

document.addEventListener('DOMContentLoaded', applyUserNick);
window.addEventListener('load', applyUserNick);
window.addEventListener('slushatel:ready', applyUserNick);

// Обновляем ник в момент открытия меню и входа в профиль
['drawer-toggle', 'open-profile'].forEach((id) => {
  const el = document.getElementById(id);
  if (el) el.addEventListener('click', applyUserNick);
});
/* ===== При каждом (пере)подключении сообщаем серверу, кто мы ===== */
socket.on('connect', () => {
  const u = getCurrentUser();
  if (u && u.id) socket.emit('user-online', u.id);
});
/* ===== Ссылка «Забыл пароль?» под формой входа ===== */
document.addEventListener('DOMContentLoaded', () => {
  const lf = document.getElementById('login-form');
  if (lf && !document.getElementById('forgot-password-link')) {
    const p = document.createElement('p');
    p.id = 'forgot-password-link';
    p.className = 'toggle-auth';
    p.style.marginTop = '14px';
    p.innerHTML = '<a href="/tools/forgot.html" style="color:var(--accent-primary);text-decoration:underline;text-underline-offset:4px;">Забыл пароль?</a>';
    lf.appendChild(p);
  }
});
