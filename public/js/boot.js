/* =========================================
   ПРОБУЖДЕНИЕ СЕРВЕРА «Слушатель»
   Показывает свой экран вместо страницы Render,
   пока бесплатный сервер поднимается.
   ========================================= */
(function () {
  if (window.__slushatelBoot) return;      // защита от повторного запуска
  window.__slushatelBoot = true;

  const HEALTH_URL = '/api/health';
  const GRACE_MS = 900;                    // не мигаем, если сервер уже awake
  const PROBE_TIMEOUT = 12000;
  const PROBE_GAP = 2500;
  const TYPICAL_WAKE = 50000;              // типичный подъём Render ~50 с
  const MAX_WAIT = 150000;
  const RING_LEN = 339.292;

  const el = document.getElementById('wake');
  if (!el) return;

  const refs = {
    ring: el.querySelector('.wake-ring .bar'),
    orb: el.querySelector('.wake-orb'),
    phase: el.querySelector('.wake-phase'),
    title: el.querySelector('.wake-title'),
    lead: el.querySelector('.wake-lead'),
    meter: el.querySelector('.wake-meter-fill'),
    elapsed: document.getElementById('wake-elapsed'),
    status: document.getElementById('wake-status'),
    phrase: el.querySelector('.wake-phrase'),
    retry: document.getElementById('wake-retry'),
    enter: document.getElementById('wake-enter'),
    call: document.getElementById('wake-call'),
    sound: document.getElementById('wake-sound'),
    motes: el.querySelector('.motes'),
    splash: document.getElementById('splash-screen')
  };

  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const PHRASES = [
    'Ты не один. Здесь тебя услышат.',
    'Дыши вместе с кругом — это помогает.',
    'Иногда всё, что нужно — чтобы кто-то был рядом.',
    'Твои чувства имеют право на существование.',
    'Просить о помощи — это не слабость.',
    'Мы уже почти проснулись. Побудь с нами.',
    'Здесь нет оценок. Здесь есть человек.'
  ];

  const COPY = {
    waking: {
      title: 'Пробуждаем пространство',
      lead: 'Сервер засыпает, когда никто не пишет. Сейчас он проснётся — обычно это меньше минуты. Пока — подыши вместе с кругом.',
      status: 'устанавливаем связь'
    },
    offline: {
      title: 'Нет соединения',
      lead: 'Похоже, телефон сейчас оффлайн. Приложение откроется само, как только сеть вернётся. Если тебе тяжело прямо сейчас — позвони, это бесплатно и анонимно.',
      status: 'ждём сеть'
    },
    slow: {
      title: 'Просыпается дольше обычного',
      lead: 'Сервер поднимается медленнее, чем мы ждали. Можно проверить вручную — или позвонить на линию помощи, если ждать нет сил.',
      status: 'сервер ещё поднимается'
    },
    ready: {
      title: 'Мы проснулись',
      lead: 'Пространство готово. Заходи — тебя ждут.',
      status: 'готово'
    }
  };

  let state = 'probing';
  let ready = false;
  let startedAt = Date.now();
  let attempts = 0;
  let runId = 0;
  let rafId = 0;
  let graceTimer = 0;
  let phraseTimer = 0;
  let phraseIndex = 0;
  let lastSecond = -1;
  let lastPhase = '';
  let destroyed = false;

  /* ---------- Пылинки ---------- */
  if (!reduceMotion && refs.motes) {
    const frag = document.createDocumentFragment();
    for (let i = 0; i < 14; i++) {
      const m = document.createElement('span');
      m.className = 'mote';
      m.style.left = (4 + Math.random() * 92).toFixed(2) + '%';
      m.style.animationDuration = (16 + Math.random() * 16).toFixed(1) + 's';
      m.style.animationDelay = (-Math.random() * 24).toFixed(1) + 's';
      m.style.setProperty('--dx', (Math.random() * 70 - 35).toFixed(0) + 'px');
      const s = (2 + Math.random() * 2.6).toFixed(1);
      m.style.width = s + 'px';
      m.style.height = s + 'px';
      frag.appendChild(m);
    }
    refs.motes.appendChild(frag);
  }

  /* ---------- Звук дыхания (по желанию, выключен по умолчанию) ---------- */
  const audio = { ctx: null, master: null, oscs: [], noise: null, on: false };

  function audioStart() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return false;
    if (!audio.ctx) {
      audio.ctx = new AC();
      audio.master = audio.ctx.createGain();
      audio.master.gain.value = 0;
      audio.master.connect(audio.ctx.destination);

      const lp = audio.ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 620;
      lp.Q.value = 0.6;
      lp.connect(audio.master);

      [174.6, 261.6].forEach(function (f, i) {
        const o = audio.ctx.createOscillator();
        o.type = 'sine';
        o.frequency.value = f;
        o.detune.value = i ? 5 : -5;
        const g = audio.ctx.createGain();
        g.gain.value = i ? 0.32 : 0.5;
        o.connect(g); g.connect(lp); o.start();
        audio.oscs.push(o);
      });

      const len = audio.ctx.sampleRate * 2;
      const buf = audio.ctx.createBuffer(1, len, audio.ctx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * 0.16;
      const src = audio.ctx.createBufferSource();
      src.buffer = buf; src.loop = true;
      const ng = audio.ctx.createGain();
      ng.gain.value = 0.22;
      src.connect(ng); ng.connect(lp); src.start();
      audio.noise = src;
    }
    if (audio.ctx.state === 'suspended') audio.ctx.resume();
    audio.on = true;
    return true;
  }

  function audioStop() {
    audio.on = false;
    if (audio.ctx && audio.master) {
      const t = audio.ctx.currentTime;
      audio.master.gain.cancelScheduledValues(t);
      audio.master.gain.setTargetAtTime(0, t, 0.2);
    }
  }

  function audioBreath(v) {
    if (!audio.on || !audio.ctx) return;
    audio.master.gain.setTargetAtTime(0.014 + 0.05 * v, audio.ctx.currentTime, 0.25);
  }

  function soundLabel(on) {
    if (!refs.sound) return;
    refs.sound.setAttribute('aria-pressed', on ? 'true' : 'false');
    const txt = refs.sound.querySelector('span');
    if (txt) txt.textContent = on ? 'Звук вкл' : 'Звук выкл';
  }

  if (refs.sound) {
    soundLabel(false);
    refs.sound.addEventListener('click', function () {
      if (audio.on) { audioStop(); soundLabel(false); localStorage.removeItem('wake-sound'); }
      else { const ok = audioStart(); soundLabel(ok); if (ok) localStorage.setItem('wake-sound', '1'); }
    });
  }

  /* ---------- Состояния ---------- */
  function setState(next) {
    state = next;
    el.dataset.state = next;
    const c = COPY[next];
    if (c) {
      if (refs.title) refs.title.textContent = c.title;
      if (refs.lead) refs.lead.textContent = c.lead;
      if (refs.status) refs.status.textContent = c.status;
    }
    if (next !== 'probing' && refs.splash) refs.splash.style.display = 'none';
    if (next === 'ready') setProgress(1);
  }

  function setProgress(p) {
    const v = Math.max(0, Math.min(1, p));
    if (refs.meter) refs.meter.style.setProperty('--progress', v.toFixed(4));
    if (refs.ring) refs.ring.style.strokeDashoffset = (RING_LEN * (1 - v)).toFixed(2);
  }

  /* ---------- Дыхание + счётчик: один rAF-цикл ---------- */
  const IN = 4000, HOLD = 4000, OUT = 6000, CYCLE = IN + HOLD + OUT;
  const ease = function (x) { return 0.5 - 0.5 * Math.cos(Math.PI * Math.max(0, Math.min(1, x))); };

  function frame(now) {
    if (destroyed) return;
    rafId = requestAnimationFrame(frame);

    const t = now % CYCLE;
    let breath, label;
    if (t < IN) { breath = ease(t / IN); label = 'Вдох · ' + Math.ceil((IN - t) / 1000); }
    else if (t < IN + HOLD) { breath = 1; label = 'Задержка · ' + Math.ceil((IN + HOLD - t) / 1000); }
    else { breath = 1 - ease((t - IN - HOLD) / OUT); label = 'Выдох · ' + Math.ceil((CYCLE - t) / 1000); }

    if (reduceMotion) breath = 0.94;
    el.style.setProperty('--breath', breath.toFixed(4));
    audioBreath(breath);

    if (label !== lastPhase && refs.phase) { refs.phase.textContent = label; lastPhase = label; }

    if (state === 'waking' || state === 'slow') {
      const ms = Date.now() - startedAt;
      const sec = Math.floor(ms / 1000);
      if (sec !== lastSecond) {
        lastSecond = sec;
        if (refs.elapsed) refs.elapsed.textContent = sec + ' с';
        setProgress(Math.min(0.96, ms / TYPICAL_WAKE));
        if (ms > MAX_WAIT && state === 'waking') setState('slow');
      }
    }
  }

  /* ---------- Ротация фраз ---------- */
  function startPhrases() {
    if (!refs.phrase) return;
    refs.phrase.textContent = PHRASES[0];
    phraseTimer = setInterval(function () {
      phraseIndex = (phraseIndex + 1) % PHRASES.length;
      refs.phrase.classList.add('swap');
      setTimeout(function () {
        if (destroyed || !refs.phrase) return;
        refs.phrase.textContent = PHRASES[phraseIndex];
        refs.phrase.classList.remove('swap');
      }, 500);
    }, 7000);
  }

  /* ---------- Опрос сервера ---------- */
  function sleep(ms, id) {
    return new Promise(function (res) {
      setTimeout(function () { res(id === runId); }, ms);
    });
  }

  async function probe() {
    attempts++;
    const ctrl = new AbortController();
    const kill = setTimeout(function () { ctrl.abort(); }, PROBE_TIMEOUT);
    try {
      const r = await fetch(HEALTH_URL + '?t=' + Date.now(), {
        signal: ctrl.signal,
        cache: 'no-store',
        headers: { Accept: 'application/json' }
      });
      clearTimeout(kill);
      if (!r.ok) return false;
      const d = await r.json();
      return !!(d && d.ok);
    } catch (e) {
      clearTimeout(kill);
      return false;
    }
  }

  async function loop() {
    const id = ++runId;
    while (!ready && !destroyed && id === runId) {
      if (!navigator.onLine) { setState('offline'); return; }
      const ok = await probe();
      if (id !== runId || destroyed) return;
      if (ok) { finish(); return; }
      if (state !== 'slow' && state !== 'offline') setState('waking');
      const go = await sleep(PROBE_GAP, id);
      if (!go) return;
    }
  }

  /* ---------- Готово ---------- */
  function finish() {
    if (ready) return;
    ready = true;
    window.__serverReady = true;
    clearTimeout(graceTimer);
    setState('ready');
    if (refs.elapsed) refs.elapsed.textContent = Math.floor((Date.now() - startedAt) / 1000) + ' с';
    window.dispatchEvent(new CustomEvent('slushatel:ready'));
    setTimeout(hide, 900);
  }

  function hide() {
    if (destroyed) return;
    el.dataset.state = 'done';
    audioStop();
    setTimeout(function () {
      destroyed = true;
      el.hidden = true;
      cancelAnimationFrame(rafId);
      clearInterval(phraseTimer);
      clearTimeout(graceTimer);
      runId++;
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      if (audio.ctx) { try { audio.ctx.close(); } catch (e) {} audio.ctx = null; }
    }, 650);
  }

  /* ---------- Сеть ---------- */
  function onOnline() {
    if (ready || destroyed) return;
    setState('waking');
    loop();
  }
  function onOffline() {
    if (ready || destroyed) return;
    runId++;
    setState('offline');
  }
  window.addEventListener('online', onOnline);
  window.addEventListener('offline', onOffline);

  /* ---------- Кнопки ---------- */
  if (refs.retry) {
    refs.retry.addEventListener('click', function () {
      if (ready) return;
      startedAt = Date.now();
      lastSecond = -1;
      setState(navigator.onLine ? 'waking' : 'offline');
      if (navigator.onLine) loop();
    });
  }
  if (refs.enter) refs.enter.addEventListener('click', hide);

  /* ---------- Старт ---------- */
  setProgress(0);
  rafId = requestAnimationFrame(frame);
  startPhrases();

  graceTimer = setTimeout(function () {
    if (!ready && !destroyed) setState(navigator.onLine ? 'waking' : 'offline');
  }, GRACE_MS);

  if (localStorage.getItem('wake-sound') === '1' && refs.sound) {
    // Браузер разрешит звук только после жеста — включим по первому касанию
    const once = function () {
      if (destroyed) return;
      if (audioStart()) soundLabel(true);
      window.removeEventListener('pointerdown', once);
    };
    window.addEventListener('pointerdown', once, { once: true });
  }

  loop();

  // Ручное управление из приложения
  window.SlushatelWake = {
    show: function () {
      if (destroyed) return;
      ready = false;
      startedAt = Date.now();
      lastSecond = -1;
      el.hidden = false;
      setState('waking');
      loop();
    },
    hide: hide,
    probe: probe
  };
})();
