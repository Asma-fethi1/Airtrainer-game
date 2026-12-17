(() => {
  'use strict';

  /* ------------------------------------------------------------------ *
   *  Helpers & config
   * ------------------------------------------------------------------ */
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));
  const TAU = Math.PI * 2;
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const rand = (a, b) => a + Math.random() * (b - a);

  const MODES = {
    gridshot: { name: 'Gridshot', hint: 'Click every target. Build a streak for bonus points.' },
    flick:    { name: 'Flick',    hint: 'Hit each target before it shrinks away.' },
    tracking: { name: 'Tracking', hint: 'Keep your cursor on the moving target. No clicking.' },
  };
  const SIZES = { small: 0.65, medium: 1, large: 1.5 };
  const DURATIONS = [30, 60];
  const FLICK_LIFE = 1400;   // ms a flick target stays alive
  const HUD_SAFE = 84;       // px reserved at the top for the HUD
  const STORE = 'aimforge:v1';

  /* ------------------------------------------------------------------ *
   *  Settings (persisted)
   * ------------------------------------------------------------------ */
  const settings = (() => {
    const d = { mode: 'gridshot', duration: 30, size: 'medium', sound: true, best: {} };
    try {
      const s = Object.assign(d, JSON.parse(localStorage.getItem(STORE) || '{}'));
      if (!MODES[s.mode]) s.mode = d.mode;
      if (!DURATIONS.includes(s.duration)) s.duration = 30;
      if (!SIZES[s.size]) s.size = 'medium';
      s.sound = s.sound !== false;
      if (!s.best || typeof s.best !== 'object') s.best = {};
      return s;
    } catch (e) {
      return d;
    }
  })();
  const saveSettings = () => {
    try { localStorage.setItem(STORE, JSON.stringify(settings)); } catch (e) { /* ignore */ }
  };
  const bestKey = () => `${settings.mode}-${settings.duration}-${settings.size}`;

  /* ------------------------------------------------------------------ *
   *  DOM
   * ------------------------------------------------------------------ */
  const canvas = $('#stage');
  const ctx = canvas.getContext('2d');
  const el = {
    hud: $('#hud'), bar: $('#bar'),
    time: $('#hudTime'), score: $('#hudScore'), acc: $('#hudAcc'),
    streak: $('#hudStreak'), streakLabel: $('#hudStreakLabel'),
    count: $('#count'), countNum: $('#countNum'), countHint: $('#countHint'),
    menu: $('#menu'), pause: $('#pause'), results: $('#results'),
    bestLine: $('#bestLine'),
    resMode: $('#resMode'), resGrade: $('#resGrade'), resScore: $('#resScore'),
    resBest: $('#resBest'), resTiles: $('#resTiles'),
  };

  /* ------------------------------------------------------------------ *
   *  Canvas sizing
   * ------------------------------------------------------------------ */
  let W = 0, H = 0, DPR = 1;
  function resize() {
    DPR = Math.min(window.devicePixelRatio || 1, 2);
    W = window.innerWidth;
    H = window.innerHeight;
    canvas.width = Math.floor(W * DPR);
    canvas.height = Math.floor(H * DPR);
    canvas.style.width = W + 'px';
    canvas.style.height = H + 'px';
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    // keep live targets on screen
    for (const t of g.targets) {
      const a = area(t.r);
      t.x = clamp(t.x, a.x0, a.x1);
      t.y = clamp(t.y, a.y0, a.y1);
    }
  }

  /* ------------------------------------------------------------------ *
   *  Game state
   * ------------------------------------------------------------------ */
  const g = {
    phase: 'menu',          // menu | countdown | playing | paused | results
    prev: 'menu',
    countLeft: 0, lastCount: 0,
    timeLeft: 0, total: 0,
    score: 0, hits: 0, misses: 0, streak: 0, bestStreak: 0, reactionSum: 0,
    trackTime: 0, onTime: 0, lock: 0, longestLock: 0, onTarget: false,
    targets: [], particles: [], ripples: [],
    mouse: { x: 0, y: 0, active: false, type: 'mouse' },
  };

  function resetRun() {
    g.score = 0; g.hits = 0; g.misses = 0; g.streak = 0; g.bestStreak = 0; g.reactionSum = 0;
    g.trackTime = 0; g.onTime = 0; g.lock = 0; g.longestLock = 0; g.onTarget = false;
    g.targets = []; g.particles = []; g.ripples = [];
    g.total = settings.duration * 1000;
    g.timeLeft = g.total;
  }

  /* ------------------------------------------------------------------ *
   *  Audio (tiny WebAudio synth, no files needed)
   * ------------------------------------------------------------------ */
  let actx = null;
  function beep(freq, dur = 0.08, type = 'sine', vol = 0.07) {
    if (!settings.sound) return;
    try {
      actx = actx || new (window.AudioContext || window.webkitAudioContext)();
      if (actx.state === 'suspended') actx.resume();
      const o = actx.createOscillator();
      const gn = actx.createGain();
      const t0 = actx.currentTime;
      o.type = type;
      o.frequency.setValueAtTime(freq, t0);
      gn.gain.setValueAtTime(vol, t0);
      gn.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      o.connect(gn); gn.connect(actx.destination);
      o.start(t0); o.stop(t0 + dur);
    } catch (e) { /* audio is optional */ }
  }

  /* ------------------------------------------------------------------ *
   *  Targets
   * ------------------------------------------------------------------ */
  const baseRadius = () => clamp(Math.min(W, H) * 0.05, 20, 42) * SIZES[settings.size];

  function area(r) {
    return { x0: r + 14, x1: Math.max(r + 14, W - r - 14), y0: HUD_SAFE + r, y1: Math.max(HUD_SAFE + r, H - r - 18) };
  }

  const easeOutBack = (x) => {
    const c1 = 1.70158, c3 = c1 + 1;
    return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
  };

  function curR(t) {
    let r = t.r * easeOutBack(clamp(t.age / 140, 0, 1));
    if (t.life !== Infinity) r *= 1 - 0.55 * clamp(t.age / t.life, 0, 1);
    return Math.max(r, 0);
  }

  function pickVelocity(t) {
    const k = clamp(Math.min(W, H) / 800, 0.7, 1.3);
    const a = rand(0, TAU);
    const s = rand(170, 330) * k;
    t.tvx = Math.cos(a) * s;
    t.tvy = Math.sin(a) * s;
    t.turn = rand(450, 1300);
  }

  function spawnTarget() {
    const mode = settings.mode;
    let r = baseRadius();
    if (mode === 'tracking') r *= 1.35;
    const a = area(r);
    let x = 0, y = 0, tries = 0;
    do {
      x = rand(a.x0, a.x1);
      y = rand(a.y0, a.y1);
      tries++;
    } while (tries < 40 && g.targets.some((t) => Math.hypot(t.x - x, t.y - y) < t.r + r + 24));

    const t = { x, y, r, age: 0, life: mode === 'flick' ? FLICK_LIFE : Infinity, vx: 0, vy: 0, tvx: 0, tvy: 0, turn: 0 };
    if (mode === 'tracking') {
      t.x = (a.x0 + a.x1) / 2;
      t.y = (a.y0 + a.y1) / 2;
      pickVelocity(t);
      t.vx = t.tvx; t.vy = t.tvy;
    }
    g.targets.push(t);
  }

  /* ------------------------------------------------------------------ *
   *  Effects
   * ------------------------------------------------------------------ */
  const PALETTE = ['#22d3ee', '#a78bfa', '#ffffff', '#34d399'];
  function burst(x, y, r, n = 14) {
    for (let i = 0; i < n; i++) {
      const a = rand(0, TAU), s = rand(80, 320);
      g.particles.push({
        x: x + Math.cos(a) * r * 0.4, y: y + Math.sin(a) * r * 0.4,
        vx: Math.cos(a) * s, vy: Math.sin(a) * s,
        age: 0, life: rand(300, 600), size: rand(2, 4.2),
        color: PALETTE[(Math.random() * PALETTE.length) | 0],
      });
    }
  }

  /* ------------------------------------------------------------------ *
   *  Input
   * ------------------------------------------------------------------ */
  function trackPointer(e) {
    g.mouse.x = e.clientX;
    g.mouse.y = e.clientY;
    g.mouse.type = e.pointerType || 'mouse';
    g.mouse.active = true;
  }
  window.addEventListener('pointermove', trackPointer, { passive: true });
  window.addEventListener('pointerdown', trackPointer, { passive: true });
  window.addEventListener('pointerup', (e) => { if (e.pointerType === 'touch') g.mouse.active = false; });
  window.addEventListener('pointercancel', () => { g.mouse.active = false; });
  document.documentElement.addEventListener('pointerleave', () => { g.mouse.active = false; });

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('pointerdown', (e) => {
    if (g.phase !== 'playing' || settings.mode === 'tracking') return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    trackPointer(e);
    shoot(e.clientX, e.clientY);
  });

  function shoot(x, y) {
    for (let i = g.targets.length - 1; i >= 0; i--) {
      const t = g.targets[i];
      if (Math.hypot(x - t.x, y - t.y) <= curR(t) + 4) {
        onHit(i, t);
        return;
      }
    }
    onMiss(x, y);
  }

  function onHit(i, t) {
    g.hits++;
    g.streak++;
    g.bestStreak = Math.max(g.bestStreak, g.streak);
    g.reactionSum += t.age;
    let pts = 100 + Math.min(g.streak, 20) * 5;
    if (settings.mode === 'flick') pts += Math.round(100 * (1 - clamp(t.age / t.life, 0, 1)));
    g.score += pts;
    burst(t.x, t.y, curR(t));
    g.targets.splice(i, 1);
    spawnTarget();
    beep(520 + Math.min(g.streak, 14) * 28, 0.07, 'sine', 0.07);
  }

  function onMiss(x, y) {
    g.misses++;
    g.streak = 0;
    g.ripples.push({ x, y, age: 0, life: 350 });
    beep(150, 0.09, 'sawtooth', 0.04);
  }

  /* ------------------------------------------------------------------ *
   *  Flow: start / pause / resume / finish
   * ------------------------------------------------------------------ */
  function hideAllScreens() {
    el.menu.hidden = true;
    el.pause.hidden = true;
    el.results.hidden = true;
  }

  function startGame() {
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    resetRun();
    hideAllScreens();
    const tracking = settings.mode === 'tracking';
    el.streakLabel.textContent = tracking ? 'Lock' : 'Streak';
    el.hud.hidden = false;
    el.bar.hidden = false;
    el.bar.style.transform = 'scaleX(1)';
    el.count.hidden = false;
    el.countHint.textContent = `${MODES[settings.mode].name} — ${MODES[settings.mode].hint}`;
    document.body.classList.add('playing');
    g.phase = 'countdown';
    g.countLeft = 3000;
    g.lastCount = 4;
    updateHud(true);
  }

  function startPlaying() {
    g.phase = 'playing';
    el.count.hidden = true;
    const n = settings.mode === 'gridshot' ? 3 : 1;
    for (let i = 0; i < n; i++) spawnTarget();
    beep(880, 0.16, 'triangle', 0.08);
  }

  function pauseGame() {
    if (g.phase !== 'playing' && g.phase !== 'countdown') return;
    g.prev = g.phase;
    g.phase = 'paused';
    g.mouse.active = false;
    document.body.classList.remove('playing');
    el.pause.hidden = false;
    $('#resumeBtn').focus();
  }

  function resumeGame() {
    if (g.phase !== 'paused') return;
    el.pause.hidden = true;
    g.phase = g.prev;
    document.body.classList.add('playing');
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  }

  function toMenu() {
    g.phase = 'menu';
    g.targets = [];
    hideAllScreens();
    el.hud.hidden = true;
    el.bar.hidden = true;
    el.count.hidden = true;
    document.body.classList.remove('playing');
    el.menu.hidden = false;
    refreshMenu();
  }

  function gradeFor(pct, tracking) {
    const th = tracking ? [80, 65, 50, 35] : [95, 85, 70, 50];
    if (pct >= th[0]) return 'S';
    if (pct >= th[1]) return 'A';
    if (pct >= th[2]) return 'B';
    if (pct >= th[3]) return 'C';
    return 'D';
  }

  function finishGame() {
    g.phase = 'results';
    g.targets = [];
    el.hud.hidden = true;
    el.bar.hidden = true;
    document.body.classList.remove('playing');

    const tracking = settings.mode === 'tracking';
    const key = bestKey();
    const prevBest = settings.best[key] || 0;
    const isNew = g.score > prevBest && g.score > 0;
    if (isNew) { settings.best[key] = g.score; saveSettings(); }

    let pct, tiles;
    if (tracking) {
      pct = g.trackTime > 0 ? (g.onTime / g.trackTime) * 100 : 0;
      tiles = [
        ['Tracking', pct.toFixed(1) + '%'],
        ['On target', (g.onTime / 1000).toFixed(1) + 's'],
        ['Longest lock', (g.longestLock / 1000).toFixed(1) + 's'],
        ['Total time', settings.duration + 's'],
      ];
    } else {
      const shots = g.hits + g.misses;
      pct = shots > 0 ? (g.hits / shots) * 100 : 0;
      tiles = [
        ['Accuracy', pct.toFixed(1) + '%'],
        ['Hits', String(g.hits)],
        ['Avg. time to hit', g.hits ? Math.round(g.reactionSum / g.hits) + ' ms' : '—'],
        ['Best streak', String(g.bestStreak)],
      ];
    }

    el.resMode.textContent = `${MODES[settings.mode].name} · ${settings.duration}s · ${settings.size}`;
    el.resGrade.textContent = g.score > 0 ? gradeFor(pct, tracking) : '—';
    el.resScore.textContent = g.score.toLocaleString();
    el.resBest.innerHTML = isNew
      ? '<span class="new">New best</span>Previous: ' + prevBest.toLocaleString()
      : 'Personal best: <b>' + Math.max(prevBest, g.score).toLocaleString() + '</b>';
    el.resTiles.innerHTML = tiles
      .map(([label, value]) => `<div class="tile"><span>${label}</span><b>${value}</b></div>`)
      .join('');

    el.results.hidden = false;
    $('#againBtn').focus();

    beep(523, 0.14, 'triangle', 0.07);
    setTimeout(() => beep(659, 0.14, 'triangle', 0.07), 120);
    setTimeout(() => beep(784, 0.26, 'triangle', 0.07), 240);
  }

  /* ------------------------------------------------------------------ *
   *  Update
   * ------------------------------------------------------------------ */
  function update(dt) {
    // particles & ripples always animate
    for (let i = g.particles.length - 1; i >= 0; i--) {
      const p = g.particles[i];
      p.age += dt;
      if (p.age >= p.life) { g.particles.splice(i, 1); continue; }
      p.x += p.vx * dt / 1000;
      p.y += p.vy * dt / 1000;
      p.vx *= 0.96; p.vy *= 0.96;
    }
    for (let i = g.ripples.length - 1; i >= 0; i--) {
      g.ripples[i].age += dt;
      if (g.ripples[i].age >= g.ripples[i].life) g.ripples.splice(i, 1);
    }

    if (g.phase === 'countdown') {
      g.countLeft -= dt;
      const n = Math.ceil(g.countLeft / 1000);
      if (n !== g.lastCount && n > 0) {
        g.lastCount = n;
        el.countNum.textContent = n;
        el.countNum.classList.remove('pop');
        void el.countNum.offsetWidth; // restart animation
        el.countNum.classList.add('pop');
        beep(440, 0.1, 'sine', 0.06);
      }
      if (g.countLeft <= 0) startPlaying();
      return;
    }

    if (g.phase !== 'playing') return;

    g.timeLeft -= dt;

    if (settings.mode === 'tracking') {
      updateTracking(dt);
    } else {
      // age targets, expire flick targets
      const expired = [];
      for (const t of g.targets) {
        t.age += dt;
        if (t.life !== Infinity && t.age >= t.life) expired.push(t);
      }
      for (const t of expired) {
        g.targets.splice(g.targets.indexOf(t), 1);
        g.misses++;
        g.streak = 0;
        g.ripples.push({ x: t.x, y: t.y, age: 0, life: 350 });
        beep(150, 0.09, 'sawtooth', 0.04);
        spawnTarget();
      }
    }

    updateHud(false);

    if (g.timeLeft <= 0) {
      g.timeLeft = 0;
      updateHud(true);
      finishGame();
    }
  }

  function updateTracking(dt) {
    const t = g.targets[0];
    if (!t) return;
    t.age += dt;
    t.turn -= dt;
    if (t.turn <= 0) pickVelocity(t);

    const k = 1 - Math.exp(-dt / 160);
    t.vx += (t.tvx - t.vx) * k;
    t.vy += (t.tvy - t.vy) * k;
    t.x += t.vx * dt / 1000;
    t.y += t.vy * dt / 1000;

    const a = area(t.r);
    if (t.x < a.x0) { t.x = a.x0; t.vx = Math.abs(t.vx); t.tvx = Math.abs(t.tvx); }
    if (t.x > a.x1) { t.x = a.x1; t.vx = -Math.abs(t.vx); t.tvx = -Math.abs(t.tvx); }
    if (t.y < a.y0) { t.y = a.y0; t.vy = Math.abs(t.vy); t.tvy = Math.abs(t.tvy); }
    if (t.y > a.y1) { t.y = a.y1; t.vy = -Math.abs(t.vy); t.tvy = -Math.abs(t.tvy); }

    const on = g.mouse.active && Math.hypot(g.mouse.x - t.x, g.mouse.y - t.y) <= curR(t) + 2;
    g.trackTime += dt;
    if (on) {
      g.onTime += dt;
      g.lock += dt;
      g.longestLock = Math.max(g.longestLock, g.lock);
      if (Math.random() < 0.18) {
        g.particles.push({
          x: g.mouse.x, y: g.mouse.y, vx: rand(-60, 60), vy: rand(-60, 60),
          age: 0, life: 350, size: rand(1.5, 3), color: '#34d399',
        });
      }
    } else {
      g.lock = 0;
    }
    g.onTarget = on;
    g.score = Math.floor(g.onTime / 10);
  }

  /* ------------------------------------------------------------------ *
   *  HUD
   * ------------------------------------------------------------------ */
  const cache = {};
  function setText(key, node, val) {
    if (cache[key] !== val) { cache[key] = val; node.textContent = val; }
  }
  function updateHud(force) {
    if (force) for (const k in cache) delete cache[k];
    const secs = Math.max(0, Math.ceil(g.timeLeft / 1000));
    setText('t', el.time, Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0'));
    setText('s', el.score, g.score.toLocaleString());
    if (settings.mode === 'tracking') {
      setText('a', el.acc, g.trackTime > 0 ? Math.round((g.onTime / g.trackTime) * 100) + '%' : '—');
      setText('k', el.streak, (g.lock / 1000).toFixed(1) + 's');
    } else {
      const shots = g.hits + g.misses;
      setText('a', el.acc, shots > 0 ? Math.round((g.hits / shots) * 100) + '%' : '—');
      setText('k', el.streak, String(g.streak));
    }
    el.bar.style.transform = 'scaleX(' + clamp(g.timeLeft / g.total, 0, 1).toFixed(4) + ')';
  }

  /* ------------------------------------------------------------------ *
   *  Rendering
   * ------------------------------------------------------------------ */
  function drawTarget(t) {
    const r = curR(t);
    if (r < 0.5) return;
    const tracked = settings.mode === 'tracking' && g.onTarget;
    const c1 = tracked ? '#34d399' : '#22d3ee';
    const c2 = tracked ? '#10b981' : '#a78bfa';

    ctx.save();
    ctx.translate(t.x, t.y);

    const gr = ctx.createLinearGradient(-r, -r, r, r);
    gr.addColorStop(0, c1);
    gr.addColorStop(1, c2);

    ctx.fillStyle = gr;
    ctx.shadowColor = c1;
    ctx.shadowBlur = r * 0.9;
    ctx.beginPath(); ctx.arc(0, 0, r, 0, TAU); ctx.fill();
    ctx.shadowBlur = 0;

    ctx.fillStyle = '#0a0c13';
    ctx.beginPath(); ctx.arc(0, 0, r * 0.68, 0, TAU); ctx.fill();

    ctx.fillStyle = gr;
    ctx.beginPath(); ctx.arc(0, 0, r * 0.46, 0, TAU); ctx.fill();

    ctx.fillStyle = '#fff';
    ctx.beginPath(); ctx.arc(0, 0, r * 0.16, 0, TAU); ctx.fill();

    if (t.life !== Infinity) {
      const left = 1 - clamp(t.age / t.life, 0, 1);
      ctx.strokeStyle = 'rgba(255,255,255,0.6)';
      ctx.lineWidth = 2;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(0, 0, r + 8, -Math.PI / 2, -Math.PI / 2 + TAU * left);
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawCrosshair() {
    const { x, y } = g.mouse;
    ctx.save();
    ctx.translate(x, y);
    ctx.strokeStyle = 'rgba(255,255,255,0.95)';
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';
    ctx.shadowColor = 'rgba(0,0,0,0.7)';
    ctx.shadowBlur = 4;
    const gap = 5, len = 9;
    ctx.beginPath();
    ctx.moveTo(-gap - len, 0); ctx.lineTo(-gap, 0);
    ctx.moveTo(gap, 0);        ctx.lineTo(gap + len, 0);
    ctx.moveTo(0, -gap - len); ctx.lineTo(0, -gap);
    ctx.moveTo(0, gap);        ctx.lineTo(0, gap + len);
    ctx.stroke();
    ctx.shadowBlur = 0;
    ctx.fillStyle = '#22d3ee';
    ctx.beginPath(); ctx.arc(0, 0, 1.9, 0, TAU); ctx.fill();
    ctx.restore();
  }

  function draw() {
    ctx.clearRect(0, 0, W, H);

    for (const t of g.targets) drawTarget(t);

    for (const rp of g.ripples) {
      const k = rp.age / rp.life;
      ctx.strokeStyle = `rgba(251,113,133,${(1 - k) * 0.8})`;
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(rp.x, rp.y, 6 + k * 26, 0, TAU); ctx.stroke();
    }

    for (const p of g.particles) {
      const k = 1 - p.age / p.life;
      ctx.globalAlpha = clamp(k, 0, 1);
      ctx.fillStyle = p.color;
      ctx.beginPath(); ctx.arc(p.x, p.y, p.size * (0.4 + 0.6 * k), 0, TAU); ctx.fill();
    }
    ctx.globalAlpha = 1;

    const showCross = (g.phase === 'playing' || g.phase === 'countdown') && g.mouse.active && g.mouse.type !== 'touch';
    if (showCross) drawCrosshair();
  }

  /* ------------------------------------------------------------------ *
   *  Main loop
   * ------------------------------------------------------------------ */
  let last = performance.now();
  function frame(ts) {
    requestAnimationFrame(frame);
    const dt = clamp(ts - last, 0, 50);
    last = ts;
    update(dt);
    draw();
  }

  /* ------------------------------------------------------------------ *
   *  Menu wiring
   * ------------------------------------------------------------------ */
  function setPressed(container, value) {
    container.querySelectorAll('button').forEach((b) => {
      b.setAttribute('aria-pressed', String(b.dataset.v === String(value)));
    });
  }

  function refreshMenu() {
    $$('#modes .mode').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mode === settings.mode)));
    setPressed($('#segDuration'), settings.duration);
    setPressed($('#segSize'), settings.size);
    setPressed($('#segSound'), settings.sound ? 'on' : 'off');
    const best = settings.best[bestKey()];
    el.bestLine.innerHTML = best ? 'Personal best: <b>' + best.toLocaleString() + '</b>' : 'No score yet for these settings.';
  }

  $$('#modes .mode').forEach((b) =>
    b.addEventListener('click', () => { settings.mode = b.dataset.mode; saveSettings(); refreshMenu(); })
  );
  $('#segDuration').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    settings.duration = Number(b.dataset.v); saveSettings(); refreshMenu();
  });
  $('#segSize').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    settings.size = b.dataset.v; saveSettings(); refreshMenu();
  });
  $('#segSound').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    settings.sound = b.dataset.v === 'on'; saveSettings(); refreshMenu();
    if (settings.sound) beep(660, 0.1);
  });

  $('#startBtn').addEventListener('click', startGame);
  $('#resumeBtn').addEventListener('click', resumeGame);
  $('#restartBtn').addEventListener('click', startGame);
  $('#quitBtn').addEventListener('click', toMenu);
  $('#againBtn').addEventListener('click', startGame);
  $('#menuBtn').addEventListener('click', toMenu);

  window.addEventListener('keydown', (e) => {
    if (e.repeat) return;
    if (e.key === 'Escape') {
      if (g.phase === 'playing' || g.phase === 'countdown') pauseGame();
      else if (g.phase === 'paused') resumeGame();
    } else if ((e.key === 'r' || e.key === 'R') && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (['playing', 'countdown', 'paused', 'results'].includes(g.phase)) startGame();
    }
  });

  document.addEventListener('visibilitychange', () => { if (document.hidden) pauseGame(); });
  window.addEventListener('blur', pauseGame);
  window.addEventListener('resize', resize);

  /* ------------------------------------------------------------------ *
   *  Boot
   * ------------------------------------------------------------------ */
  resize();
  g.mouse.x = W / 2;
  g.mouse.y = H / 2;
  refreshMenu();
  requestAnimationFrame(frame);
})();