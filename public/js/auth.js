import { showScreen, updateUserHeader, socket, setCurrentUser } from './app.js';

/* =========================================
   АВТОРИЗАЦИЯ + ПОДТВЕРЖДЕНИЕ ПОЧТЫ
   ========================================= */

let pendingEmail = '';
let resendTimer = 0;
let lifeTimer = 0;
let resendLeft = 0;
let lifeLeft = 0;
let busy = false;

const $ = (id) => document.getElementById(id);

function getFingerprint() {
  return navigator.userAgent + window.screen.width + window.screen.height + navigator.language;
}

async function api(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  let data = {};
  try { data = await res.json(); } catch (e) { /* пустой ответ */ }
  return { ok: res.ok, status: res.status, data };
}

/* ---------- экран кода ---------- */
function digits() {
  return Array.from(document.querySelectorAll('.code-cell'));
}

function clearCode() {
  digits().forEach((i) => { i.value = ''; i.classList.remove('filled', 'bad'); });
}

function codeValue() {
  return digits().map((i) => i.value).join('');
}

function focusFirstEmpty() {
  const list = digits();
  const empty = list.find((i) => !i.value);
  (empty || list[list.length - 1]).focus();
}

function showVerify(email, opts) {
  pendingEmail = email;
  localStorage.setItem('pendingEmail', email);
  clearCode();
  $('verify-email-label').textContent = email;
  $('verify-hint').textContent = opts.existingAccount
    ? 'Этот аккаунт ещё не подтверждён. Мы отправили код на почту.'
    : 'Мы отправили письмо с кодом. Проверь входящие и папку «Спам».';
  $('verify-error').textContent = '';
  $('verify-error').classList.add('hidden');
  if (opts.devCode) {
    $('verify-dev').textContent = 'Почта пока не настроена. Твой код: ' + opts.devCode;
    $('verify-dev').classList.remove('hidden');
  } else {
    $('verify-dev').classList.add('hidden');
  }
  startTimers(opts.resendIn || 60, opts.expiresIn || 900);
  showScreen('verify-screen');
  setTimeout(focusFirstEmpty, 350);
}

function startTimers(resendSec, lifeSec) {
  resendLeft = resendSec;
  lifeLeft = lifeSec;
  clearInterval(resendTimer);
  clearInterval(lifeTimer);
  paintTimers();

  resendTimer = setInterval(() => {
    resendLeft = Math.max(0, resendLeft - 1);
    paintTimers();
    if (resendLeft === 0) clearInterval(resendTimer);
  }, 1000);

  lifeTimer = setInterval(() => {
    lifeLeft = Math.max(0, lifeLeft - 1);
    paintTimers();
    if (lifeLeft === 0) {
      clearInterval(lifeTimer);
      showError('Код истёк. Нажми «Отправить код ещё раз».');
    }
  }, 1000);
}

function paintTimers() {
  const btn = $('verify-resend');
  if (resendLeft > 0) {
    btn.disabled = true;
    btn.textContent = `Отправить ещё раз через ${resendLeft} с`;
  } else {
    btn.disabled = false;
    btn.textContent = 'Отправить код ещё раз';
  }
  const m = Math.floor(lifeLeft / 60);
  const s = String(lifeLeft % 60).padStart(2, '0');
  $('verify-life').textContent = lifeLeft > 0 ? `Код действует ещё ${m}:${s}` : 'Код больше не действует';
}

function showError(text) {
  const box = $('verify-error');
  box.textContent = text;
  box.classList.remove('hidden');
  digits().forEach((i) => i.classList.add('bad'));
  setTimeout(() => digits().forEach((i) => i.classList.remove('bad')), 600);
}

function setBusy(state) {
  busy = state;
  $('verify-submit').disabled = state;
  $('verify-submit').textContent = state ? 'Проверяем…' : 'Подтвердить';
}

async function submitCode() {
  if (busy) return;
  const code = codeValue();
  if (code.length !== 6) { showError('Введи все 6 цифр из письма.'); focusFirstEmpty(); return; }

  setBusy(true);
  const { ok, data } = await api('/api/verify-email', { email: pendingEmail, code });
  setBusy(false);

  if (!ok) {
    showError(data.error || 'Не удалось проверить код.');
    if (data.expired) {
      clearInterval(lifeTimer);
      lifeLeft = 0;
      paintTimers();
    }
    clearCode();
    focusFirstEmpty();
    return;
  }

  clearInterval(resendTimer);
  clearInterval(lifeTimer);
  localStorage.removeItem('pendingEmail');
  localStorage.setItem('token', data.token);
  setCurrentUser(data.user);
  showScreen('main-screen');
  updateUserHeader();
  socket.emit('user-online', data.user.id);
}

/* ---------- инициализация ---------- */
export function initAuth() {
  const loginForm = $('login-form');
  const regForm = $('register-form');

  $('show-register')?.addEventListener('click', () => {
    loginForm.classList.add('hidden');
    regForm.classList.remove('hidden');
    $('login-nick').value = '';
    $('login-pass').value = '';
  });

  if (regForm && !$('back-to-login')) {
    const p = document.createElement('p');
    p.id = 'back-to-login';
    p.className = 'toggle-auth';
    p.innerHTML = 'Уже есть аккаунт? <span id="show-login" tabindex="0" role="button">Войти</span>';
    regForm.insertBefore(p, regForm.querySelector('button[type="submit"]'));
    $('show-login').addEventListener('click', () => {
      regForm.classList.add('hidden');
      loginForm.classList.remove('hidden');
    });
  }

  /* --- вход --- */
  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = loginForm.querySelector('button[type="submit"]');
    btn.disabled = true; btn.textContent = 'Входим…';

    const { ok, data } = await api('/api/login', {
      nickname: $('login-nick').value.trim(),
      password: $('login-pass').value,
      fingerprint: getFingerprint()
    });

    btn.disabled = false; btn.textContent = 'Войти';

    if (!ok) { alert(data.error || 'Не удалось войти'); return; }

    if (data.needVerification) {
      showVerify(data.email, data);
      return;
    }

    localStorage.setItem('token', data.token);
    setCurrentUser(data.user);
    showScreen('main-screen');
    updateUserHeader();
    socket.emit('user-online', data.user.id);
  });

  /* --- регистрация --- */
  regForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const nickname = $('reg-nick').value.trim();
    const email = $('reg-email').value.trim();
    const btn = regForm.querySelector('button[type="submit"]');

    btn.disabled = true; btn.textContent = 'Отправляем код…';

    const val = await api('/api/validate-nickname', { nickname });
    if (!val.data.valid) {
      btn.disabled = false; btn.textContent = 'Зарегистрироваться';
      alert('Пожалуйста, выбери другой никнейм. Этот не подходит.');
      return;
    }

    const { ok, data } = await api('/api/register', {
      nickname,
      email,
      password: $('reg-pass').value,
      age: parseInt($('reg-age').value, 10),
      gender: $('reg-gender').value,
      avatar_type: window.selectedAvatarType,
      avatar_bg_color: window.selectedAvatarBg,
      avatar_content: window.selectedAvatarContent,
      fingerprint: getFingerprint()
    });

    btn.disabled = false; btn.textContent = 'Зарегистрироваться';

    if (!ok) { alert(data.error || 'Не удалось начать регистрацию'); return; }
    if (data.needVerification) showVerify(data.email, data);
  });

  /* --- поля кода --- */
  const cells = digits();
  cells.forEach((input, idx) => {
    input.addEventListener('input', (e) => {
      const v = e.target.value.replace(/\D/g, '');
      if (v.length > 1) {
        // вставка нескольких цифр
        v.split('').forEach((d, k) => { if (cells[idx + k]) { cells[idx + k].value = d; cells[idx + k].classList.add('filled'); } });
        const next = Math.min(idx + v.length, cells.length - 1);
        cells[next].focus();
      } else {
        e.target.value = v;
        e.target.classList.toggle('filled', !!v);
        if (v && idx < cells.length - 1) cells[idx + 1].focus();
      }
      if (codeValue().length === 6) setTimeout(submitCode, 180);
    });

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Backspace' && !input.value && idx > 0) {
        cells[idx - 1].value = '';
        cells[idx - 1].classList.remove('filled');
        cells[idx - 1].focus();
        e.preventDefault();
      }
      if (e.key === 'ArrowLeft' && idx > 0) { cells[idx - 1].focus(); e.preventDefault(); }
      if (e.key === 'ArrowRight' && idx < cells.length - 1) { cells[idx + 1].focus(); e.preventDefault(); }
      if (e.key === 'Enter') { submitCode(); e.preventDefault(); }
    });

    input.addEventListener('paste', (e) => {
      e.preventDefault();
      const text = (e.clipboardData || window.clipboardData).getData('text').replace(/\D/g, '').slice(0, 6);
      if (!text) return;
      cells.forEach((c, k) => {
        c.value = text[k] || '';
        c.classList.toggle('filled', !!text[k]);
      });
      cells[Math.min(text.length, cells.length - 1)].focus();
      if (text.length === 6) setTimeout(submitCode, 180);
    });

    input.addEventListener('focus', () => input.select());
  });

  $('verify-submit').addEventListener('click', submitCode);

  $('verify-resend').addEventListener('click', async () => {
    if (resendLeft > 0) return;
    const btn = $('verify-resend');
    btn.disabled = true; btn.textContent = 'Отправляем…';
    const { ok, data } = await api('/api/resend-code', { email: pendingEmail });
    if (!ok) {
      showError(data.error || 'Не удалось отправить письмо.');
      if (data.retryIn) startTimers(data.retryIn, lifeLeft || 900);
      else paintTimers();
      return;
    }
    clearCode();
    $('verify-error').classList.add('hidden');
    if (data.devCode) {
      $('verify-dev').textContent = 'Почта пока не настроена. Твой код: ' + data.devCode;
      $('verify-dev').classList.remove('hidden');
    }
    startTimers(data.resendIn || 60, data.expiresIn || 900);
    focusFirstEmpty();
  });

  $('verify-back').addEventListener('click', () => {
    clearInterval(resendTimer);
    clearInterval(lifeTimer);
    localStorage.removeItem('pendingEmail');
    showScreen('auth-screen');
    regForm.classList.remove('hidden');
    loginForm.classList.add('hidden');
  });

  /* --- выход --- */
  $('logout-btn')?.addEventListener('click', () => {
    localStorage.removeItem('token');
    localStorage.removeItem('currentUser');
    localStorage.removeItem('pendingEmail');
    window.location.reload();
  });
}
