/* Слушатель · атмосфера: прохладный лес, плавный параллакс, мягкие отклики */
(function () {
  'use strict';
  var ctx = null, master = null, windGain = null;
  var enabled = localStorage.getItem('slushatel_sound') !== 'off';
  var ICON_ON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/></svg>';
  var ICON_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4z"/><line x1="16" y1="9" x2="22" y2="15"/><line x1="22" y1="9" x2="16" y2="15"/></svg>';

  function ensure() {
    if (ctx) return;
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    ctx = new AC();
    master = ctx.createGain();
    master.gain.value = enabled ? 0.5 : 0;
    master.connect(ctx.destination);
    var len = ctx.sampleRate * 4, buf = ctx.createBuffer(1, len, ctx.sampleRate), d = buf.getChannelData(0), last = 0;
    for (var i = 0; i < len; i++) { var w = Math.random() * 2 - 1; last = (last + 0.02 * w) / 1.02; d[i] = last * 3.5; }
    var src = ctx.createBufferSource(); src.buffer = buf; src.loop = true;
    var lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 400; lp.Q.value = 0.6;
    windGain = ctx.createGain(); windGain.gain.value = 0.12;
    var lfo = ctx.createOscillator(); lfo.frequency.value = 0.06;
    var lfoG = ctx.createGain(); lfoG.gain.value = 0.05;
    lfo.connect(lfoG); lfoG.connect(windGain.gain); lfo.start();
    src.connect(lp); lp.connect(windGain); windGain.connect(master); src.start();
    var src2 = ctx.createBufferSource(); src2.buffer = buf; src2.loop = true; src2.playbackRate.value = 1.7;
    var bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 2400; bp.Q.value = 1.2;
    var g2 = ctx.createGain(); g2.gain.value = 0.013;
    src2.connect(bp); bp.connect(g2); g2.connect(master); src2.start();
  }
  function resume() { ensure(); if (ctx && ctx.state === 'suspended') ctx.resume(); }
  function setEnabled(on) {
    enabled = on; localStorage.setItem('slushatel_sound', on ? 'on' : 'off');
    if (ctx && master) { master.gain.cancelScheduledValues(ctx.currentTime); master.gain.linearRampToValueAtTime(on ? 0.5 : 0, ctx.currentTime + 0.6); }
    paint();
  }
  function paint() {
    document.querySelectorAll('[data-sound]').forEach(function (b) {
      b.setAttribute('aria-pressed', enabled ? 'true' : 'false');
      b.classList.toggle('off', !enabled);
      b.title = enabled ? 'Выключить звук леса' : 'Включить звук леса';
      var ic = b.querySelector('[data-sound-icon]'); if (ic) ic.innerHTML = enabled ? ICON_ON : ICON_OFF;
      var lb = b.querySelector('[data-sound-label]'); if (lb) lb.textContent = enabled ? 'Звук вкл' : 'Звук выкл';
    });
  }
  function chime(kind) {
    if (!enabled || !ctx || ctx.state !== 'running') return;
    var t = ctx.currentTime;
    var f = kind === 'send' ? 660 : kind === 'receive' ? 520 : kind === 'success' ? 784 : 440;
    function note(freq, at, dur, vol) {
      var o = ctx.createOscillator(), g = ctx.createGain();
      o.type = 'sine'; o.frequency.setValueAtTime(freq, at); o.frequency.exponentialRampToValueAtTime(freq * 1.35, at + 0.16);
      g.gain.setValueAtTime(0.0001, at); g.gain.exponentialRampToValueAtTime(vol, at + 0.04); g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
      o.connect(g); g.connect(master); o.start(at); o.stop(at + dur + 0.05);
    }
    note(f, t, 0.6, 0.09);
    if (kind === 'success') note(f * 1.5, t + 0.16, 0.7, 0.07);
  }
  function swell(on) { if (ctx && windGain) { windGain.gain.cancelScheduledValues(ctx.currentTime); windGain.gain.linearRampToValueAtTime(on ? 0.2 : 0.12, ctx.currentTime + 1.6); } }

  /* плавный (демпфированный) параллакс: курсор + скролл */
  var tx = 0, ty = 0, tsy = 0, cx = 0, cy = 0, csy = 0, loopOn = false;
  function tick() {
    cx += (tx - cx) * 0.055; cy += (ty - cy) * 0.055; csy += (tsy - csy) * 0.07;
    var r = document.documentElement.style;
    r.setProperty('--px', cx.toFixed(4)); r.setProperty('--py', cy.toFixed(4)); r.setProperty('--sy', csy.toFixed(4));
    if (Math.abs(tx - cx) > 0.0005 || Math.abs(ty - cy) > 0.0005 || Math.abs(tsy - csy) > 0.0005) requestAnimationFrame(tick);
    else loopOn = false;
  }
  function kick() { if (!loopOn) { loopOn = true; requestAnimationFrame(tick); } }
  function parallax() {
    window.addEventListener('pointermove', function (e) {
      tx = (e.clientX / window.innerWidth - 0.5) * 2; ty = (e.clientY / window.innerHeight - 0.5) * 2; kick();
    }, { passive: true });
    window.addEventListener('scroll', function () {
      var max = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
      tsy = Math.min(1, Math.max(0, window.scrollY / max)); kick();
    }, { passive: true });
  }
  function reveal() {
    var els = document.querySelectorAll('[data-reveal]');
    if (!('IntersectionObserver' in window)) { els.forEach(function (el) { el.classList.add('in'); }); return; }
    var io = new IntersectionObserver(function (es) { es.forEach(function (en) { if (en.isIntersecting) { en.target.classList.add('in'); io.unobserve(en.target); } }); }, { threshold: 0.1, rootMargin: '0px 0px -6% 0px' });
    els.forEach(function (el) { io.observe(el); });
  }
  function countUp(el, to) {
    var from = parseInt(el.textContent, 10) || 0;
    if (from === to) { el.textContent = to; return; }
    var t0 = performance.now(), dur = 1200;
    (function step(t) { var p = Math.min(1, (t - t0) / dur); var e = p === 1 ? 1 : 1 - Math.pow(2, -10 * p); el.textContent = Math.round(from + (to - from) * e); if (p < 1) requestAnimationFrame(step); })(t0);
  }
  function ripple() {
    document.addEventListener('pointerdown', function (e) {
      var b = e.target.closest && e.target.closest('.btn'); if (!b) return;
      var r = b.getBoundingClientRect(), s = document.createElement('span');
      var size = Math.max(r.width, r.height);
      s.className = 'ripple'; s.style.width = s.style.height = size + 'px';
      s.style.left = (e.clientX - r.left - size / 2) + 'px'; s.style.top = (e.clientY - r.top - size / 2) + 'px';
      b.appendChild(s); setTimeout(function () { s.remove(); }, 850);
    });
  }
  function trap(el) {
    function key(e) {
      if (e.key === 'Escape') { el.dispatchEvent(new CustomEvent('atmo-escape')); return; }
      if (e.key !== 'Tab') return;
      var f = el.querySelectorAll('button,input,select,textarea,a[href]'); if (!f.length) return;
      var first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
    el.addEventListener('keydown', key);
    return function () { el.removeEventListener('keydown', key); };
  }

  window.Atmo = { resume: resume, setEnabled: setEnabled, isEnabled: function () { return enabled; }, chime: chime, swell: swell, parallax: parallax, reveal: reveal, countUp: countUp, ripple: ripple, trap: trap, paint: paint };
  document.addEventListener('pointerdown', resume);
  document.addEventListener('keydown', resume);
  document.addEventListener('DOMContentLoaded', function () { paint(); parallax(); reveal(); ripple(); });
})();
