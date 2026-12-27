import { socket, getCurrentUser, getToken, showScreen, showModal, closeModal } from './app.js';

/* =========================================
   ЧАТ И СЕССИИ
   ========================================= */

let currentSession = null;

export function initChat() {
  /* ---------- найти слушателя (рассказчик) ---------- */
  document.getElementById('find-listener')?.addEventListener('click', async () => {
    const user = getCurrentUser();
    if (!user) return;
    const token = getToken();
    const prefGender = document.getElementById('pref-gender').value;
    const minAge = parseInt(document.getElementById('min-age').value, 10);
    const maxAge = parseInt(document.getElementById('max-age').value, 10);

    if (maxAge - minAge > 4) {
      alert('Разница возрастов не должна быть больше 4 лет.');
      return;
    }

    try {
      const res = await fetch(`/api/online-listeners?prefGender=${encodeURIComponent(prefGender)}&minAge=${minAge}&maxAge=${maxAge}`, {
        headers: { Authorization: 'Bearer ' + token }
      });
      const listeners = await res.json();

      if (!Array.isArray(listeners) || listeners.length === 0) {
        alert('Сейчас нет свободных слушателей под твои фильтры. Попробуй расширить возраст или подожди немного.');
        return;
      }

      const chosen = listeners[Math.floor(Math.random() * listeners.length)];
      const mode = confirm('Поговорить с ' + chosen.nickname + ' голосом?\n\nОК — голосом, Отмена — текстом') ? 'audio' : 'text';

      showModal('Ищем собеседника…', 'Отправляем запрос ' + chosen.nickname, []);
      socket.emit('request-session', { storytellerId: user.id, listenerId: chosen.id, mode });
    } catch (e) {
      alert('Не удалось найти слушателя: ' + e.message);
    }
  });

  /* ---------- найти рассказчика (слушатель) ---------- */
  document.getElementById('find-storyteller')?.addEventListener('click', async () => {
    const user = getCurrentUser();
    const token = getToken();
    if (!user || !token) return;

    try {
      const res = await fetch('/api/free-storytellers', {
        headers: { Authorization: 'Bearer ' + token }
      });
      if (!res.ok) {
        alert('Эта кнопка только для слушателей.');
        return;
      }
      const list = await res.json();

      if (!Array.isArray(list) || list.length === 0) {
        alert('Сейчас нет свободных рассказчиков онлайн. Подожди немного — кто-нибудь появится.');
        return;
      }

      const person = list[Math.floor(Math.random() * list.length)];
      const ok = confirm('Пригласить ' + person.nickname + ' (' + person.age + ' лет) поговорить текстом?');
      if (!ok) return;

      showModal('Приглашение отправлено', 'Ждём ответа от ' + person.nickname + '…', []);
      socket.emit('request-session', { storytellerId: person.id, listenerId: user.id, mode: 'text' });
    } catch (e) {
      alert('Не удалось найти рассказчика: ' + e.message);
    }
  });

  /* ---------- пауза слушателя ---------- */
  document.getElementById('stop-listening')?.addEventListener('click', () => {
    alert('Пауза: ты временно не будешь получать запросы. Чтобы вернуться — обнови страницу.');
  });

  /* ---------- входящий запрос ---------- */
  socket.on('session-request', (data) => {
    const who = data.invited ? 'рассказчик' : 'собеседник';
    showModal(
      'Кто-то хочет поговорить',
      (data.invited ? 'Тебя приглашают поговорить. ' : '') + 'Режим: ' + (data.mode === 'audio' ? 'голосом' : 'текстом'),
      [
        { text: 'Принять', class: 'btn-primary', action: () => {
          socket.emit('respond-session', { sessionId: data.sessionId, accepted: true });
          closeModal();
          startSession(data.sessionId, data.mode, data.storytellerId);
        }},
        { text: 'Отклонить', class: 'btn-secondary', action: () => {
          socket.emit('respond-session', { sessionId: data.sessionId, accepted: false, reason: 'Отклонено' });
          closeModal();
        }}
      ]
    );
  });

  /* ---------- сессия принята ---------- */
  socket.on('session-accepted', (data) => {
    closeModal();
    startSession(data.sessionId, data.mode);
  });

  /* ---------- сессия отклонена ---------- */
  socket.on('session-rejected', (data) => {
    closeModal();
    alert(data.reason || 'Собеседник сейчас недоступен. Попробуй ещё раз.');
  });

  /* ---------- новые сообщения ---------- */
  socket.on('new-message', (data) => {
    if (!currentSession || currentSession.id !== data.sessionId) {
      // сообщение из активной сессии без id — показываем всё равно
    }
    addMessage(data.senderId, data.text, data.timestamp);
  });

  socket.on('message-blocked', (data) => {
    alert(data.warning || 'Сообщение не отправлено.');
  });

  socket.on('user-banned', (data) => {
    alert('Ты временно ограничен (' + data.duration + ') за нарушения правил.');
  });

  /* ---------- завершение ---------- */
  socket.on('session-ended', () => {
    endSession();
  });

  document.getElementById('end-session-btn')?.addEventListener('click', () => {
    if (!currentSession) return;
    if (!confirm('Завершить разговор?')) return;
    socket.emit('end-session', { sessionId: currentSession.id });
    endSession();
  });

  /* ---------- отправка сообщения ---------- */
  document.getElementById('send-msg')?.addEventListener('click', sendMessage);
  document.getElementById('message-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); sendMessage(); }
  });

  /* ---------- SOS ---------- */
  document.getElementById('sos-btn')?.addEventListener('click', () => {
    if (!currentSession) return;
    socket.emit('sos-triggered', { sessionId: currentSession.id });
  });

  /* ---------- жалоба ---------- */
  document.getElementById('report-btn')?.addEventListener('click', () => {
    if (!currentSession) return;
    showModal('Пожаловаться на собеседника', 'Выбери причину:', [
      { text: 'Домогательства / непристойное поведение', class: 'btn-danger', action: () => sendReport('Домогательства / непристойное поведение') },
      { text: 'Оскорбления / агрессия', class: 'btn-danger', action: () => sendReport('Оскорбления / агрессия') },
      { text: 'Спам / реклама', class: 'btn-secondary', action: () => sendReport('Спам / реклама') },
      { text: 'Другое', class: 'btn-secondary', action: () => sendReport('Другое') },
      { text: 'Отмена', class: 'btn-text', action: closeModal }
    ]);
  });
}

function sendMessage() {
  const input = document.getElementById('message-input');
  const text = input.value.trim();
  if (!text || !currentSession) return;
  const user = getCurrentUser();
  socket.emit('send-message', { sessionId: currentSession.id, senderId: user.id, text });
  input.value = '';
}

function sendReport(reason) {
  if (!currentSession) return;
  const user = getCurrentUser();
  socket.emit('report-user', {
    sessionId: currentSession.id,
    reporterId: user.id,
    reportedId: currentSession.partnerId,
    reason,
    htmlSnapshot: ''
  });
  closeModal();
  alert('Жалоба отправлена. Спасибо, что помогаешь делать пространство безопаснее.');
}

function startSession(sessionId, mode, partnerId) {
  const user = getCurrentUser();
  currentSession = { id: sessionId, mode, partnerId: partnerId || null };
  document.getElementById('chat-messages').innerHTML = '';
  document.getElementById('chat-partner').textContent = 'Собеседник';
  document.getElementById('message-input').value = '';

  const audio = document.getElementById('audio-controls');
  if (mode === 'audio') audio.classList.remove('hidden');
  else audio.classList.add('hidden');

  const sos = document.getElementById('sos-btn');
  if (user && user.age <= 14) sos.classList.remove('hidden');
  else sos.classList.add('hidden');

  showScreen('chat-screen');

  addSystemMessage('Разговор начался. Будь добр и помни: здесь тебя услышат.');
}

function endSession() {
  currentSession = null;
  document.getElementById('audio-controls').classList.add('hidden');
  document.getElementById('sos-btn').classList.add('hidden');
  showScreen('main-screen');
  addSystemMessageLocal('Разговор завершён.');
}

function addMessage(senderId, text, timestamp) {
  const area = document.getElementById('chat-messages');
  if (!area) return;
  const user = getCurrentUser();
  const mine = user && String(senderId) === String(user.id);
  const div = document.createElement('div');
  div.className = 'message ' + (mine ? 'message-mine' : 'message-other');
  if (String(senderId) === 'system') div.className = 'message message-system';
  const t = timestamp ? new Date(timestamp).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : '';
  div.innerHTML = '<div class="message-text">' + escapeHtml(text) + '</div>' + (t ? '<div class="message-time">' + t + '</div>' : '');
  area.appendChild(div);
  area.scrollTop = area.scrollHeight;
}

function addSystemMessage(text) {
  addMessage('system', text, new Date().toISOString());
}

function addSystemMessageLocal(text) {
  setTimeout(() => {
    const area = document.getElementById('chat-messages');
    if (area) {
      const div = document.createElement('div');
      div.className = 'message message-system';
      div.innerHTML = '<div class="message-text">' + escapeHtml(text) + '</div>';
      area.appendChild(div);
    }
  }, 100);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
