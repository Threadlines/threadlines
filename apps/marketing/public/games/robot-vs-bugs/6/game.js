'use strict';

// ---------- Numbers to play with ----------
const ROBOT_SPEED = 240;      // how fast the robot moves
const ROBOT_SIZE = 21;
const SHOT_GAP = 0.4;         // seconds between shots
const SHOT_SPEED = 760;
const HEARTS = 3;
const SAFE_TIME = 1.5;        // seconds of safety after losing a heart
const MAX_BUGS = 150;
const CHARGE_SPEED = 640;     // a boss at full tilt
const HIT_TIME = 0.11;        // seconds a bug flashes white before it bursts
const KNOCKBACK = 360;        // how hard a shot shoves a bug
const BLAST_REACH = 340;      // how far the blast goes when the robot is hurt
const BLAST_POWER = 1150;
const GEM_REACH = 95;         // gems closer than this fly to the robot

// How many gems the next upgrade costs. The first one comes quickly.
const gemsNeeded = level => Math.round(4 + level * 5 + level * level * 0.7);

// How the bugs get harder. t is the number of seconds survived.
// They come in rushes, about one every 15 seconds, with a breather in between.
const rush = t => 0.35 + 3.2 * Math.max(0, Math.sin(t * 0.42 - 0.6)) ** 2;
const bugsPerSecond = t => (1.5 + t * 0.018) * rush(t);
const bugSpeed = t => Math.min(105 + t * 0.4, 185);
const bugHealth = t => 1 + Math.floor(Math.max(0, t - 60) / 60 + Math.random() * 0.8);   // hits it takes


// The three special kinds. Ordinary bugs use the numbers above.
const FAST_FROM = 18, BIG_FROM = 32, BOSS_EVERY = 45;    // seconds
const fastChance = t => t < FAST_FROM ? 0 : Math.min(0.12 + (t - FAST_FROM) * 0.0012, 0.28);
const bigChance = t => t < BIG_FROM ? 0 : Math.min(0.05 + (t - BIG_FROM) * 0.0006, 0.14);
const fastSpeed = t => Math.min(205 + t * 0.3, 250);
const bigHealth = t => Math.round(5 + t / 18);
const bossHealth = rank => Math.round(32 * rank ** 1.4);
const bossGems = rank => 24 + rank * 8;

// ---------- Upgrades ----------
// what() gets the level you would have after picking it.
const UPGRADES = {
  rapid: { name: 'Faster shots', tint: '#ffc95c', max: 6, what: () => 'Shoot 25% more often' },
  multi: { name: 'Extra shot', tint: '#ff9f5c', max: 5, what: n => 'Fire ' + (n + 1) + ' shots at once' },
  saws: { name: 'Spinning saws', tint: '#a9d4ff', max: 6, what: n => (n + 1) + ' saws circle around you' },
  zap: { name: 'Lightning', tint: '#b79bff', max: 6, what: n => 'Jumps across ' + (1 + n * 2) + ' bugs' },
  pierce: { name: 'Piercing shots', tint: '#ff7fae', max: 4, what: n => 'Shots fly through ' + n + (n === 1 ? ' bug' : ' bugs') },
  magnet: { name: 'Gem magnet', tint: '#5effc8', max: 4, what: () => 'Pull in gems from farther away' },
  speed: { name: 'Quick feet', tint: '#9df06a', max: 4, what: () => 'Run 12% faster' },
  heart: { name: 'Repair', tint: '#ff5f83', max: Infinity, what: () => 'Get one heart back' },
};
const shotGap = () => SHOT_GAP * 0.8 ** has.rapid;
const topSpeed = () => ROBOT_SPEED * (1 + 0.12 * has.speed);
const SAW_SIZE = 18, SAW_ORBIT = 92;
const zapGap = () => 2.3 * 0.88 ** (has.zap - 1);

// ---------- Page ----------
const canvas = document.getElementById('game');
const ctx = canvas.getContext('2d', { alpha: false });
const hud = document.getElementById('hud');
const heartIcons = [...document.querySelectorAll('#hearts svg')];
const heartsBox = document.getElementById('hearts');
const clock = document.getElementById('clock');
const overBox = document.getElementById('over');
const result = document.getElementById('result');
const again = document.getElementById('again');
const record = document.getElementById('record');
const bestLine = document.getElementById('best');
const muteButton = document.getElementById('mute');
const pauseBox = document.getElementById('paused');
const resumeButton = document.getElementById('resume');
const pickBox = document.getElementById('pick');
const cardsBox = document.getElementById('cards');
const gemFill = document.getElementById('gemfill');
const calm = matchMedia('(prefers-reduced-motion: reduce)');

// ---------- State ----------
let W = 0, H = 0;             // size of the play area in game units
let scale = 1, dpr = 1;       // game units to screen pixels

let state = 'ready';          // ready, playing, picking, paused, dying, over
let time = 0, shownSecond = -1;
let hearts = HEARTS;
let safe = 0, freeze = 0, shake = 0, flash = 0, dyingFor = 0;
let spawnDebt = 0, sides = [];
let shotWait = 0;
let bugs = [], shots = [], bits = [], rings = [], flashes = [], splats = [], blasts = [];
let gems = [], arcs = [], strikes = [];
let has = {};                 // how many times each upgrade was picked
let level = 0, gemCount = 0, offers = [], offeredAt = 0;
let bossCount = 0, warned = false, bossLeft = -1, bossLook = 6, bossTrail = 1, bossSlide = 0;
let sawTurn = 0, zapWait = 0, pace = 1;
let tick = 0;                 // keeps running, for swaying and glowing
const robot = { x: 0, y: 0, vx: 0, vy: 0, aim: 0, kick: 0, step: 0, blink: 2, lookX: 0, lookY: 0,
  side: 1, lamp: 0, swing: 0, swingSpeed: 0, fear: 0, charge: 0 };

const rand = (a, b) => a + Math.random() * (b - a);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const formatTime = s => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
function turnTo(from, to, amount) {
  const d = Math.atan2(Math.sin(to - from), Math.cos(to - from));
  return from + d * Math.min(1, amount);
}

// ---------- Window size ----------
let hudBottom = 46;
let repaint = 0, sharpest = 2;
function resize() {
  const w = Math.max(1, innerWidth), h = Math.max(1, innerHeight);
  const oldW = W, oldH = H;
  dpr = Math.min(devicePixelRatio || 1, sharpest);
  // Phones and laptops get a play area of about the same size, so both are equally hard.
  scale = clamp(Math.sqrt(w * h) / 900, 0.74, 1.5);
  W = w / scale;
  H = h / scale;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  if (oldW) {
    for (const o of [robot, ...bugs, ...shots, ...splats, ...gems]) { o.x *= W / oldW; o.y *= H / oldH; }
  } else {
    robot.x = W / 2;
    robot.y = H / 2;
  }
  hudBottom = hud.getBoundingClientRect().bottom;
  // Painting the garden takes a moment, so wait until the window stops changing.
  clearTimeout(repaint);
  if (ground) { draw(); repaint = setTimeout(() => { paintArt(); draw(); }, 150); }
  else paintArt();
}

// ---------- Moving ----------
const KEYS = {
  ArrowUp: 'up', KeyW: 'up', ArrowDown: 'down', KeyS: 'down',
  ArrowLeft: 'left', KeyA: 'left', ArrowRight: 'right', KeyD: 'right',
};
const held = new Set();
const STICK = 52;             // how far to drag for full speed, in screen pixels
let stick = null;
let usedKeys = false;

function letGo() { held.clear(); stick = null; }

addEventListener('keydown', e => {
  if (state === 'picking' && !e.repeat) pickWithKeys(e);
  if (e.metaKey || e.ctrlKey || e.altKey) { held.clear(); return; }
  if (e.key.toLowerCase() === 'p' && !e.repeat) {
    usedKeys = true;
    if (state === 'paused') resumeGame();
    else pauseGame();
  }
  if (!KEYS[e.code]) return;
  e.preventDefault();
  held.add(e.code);
  usedKeys = true;
  if (state === 'ready') start();
});
addEventListener('keyup', e => {
  if (e.key === 'Meta') held.clear();
  held.delete(e.code);
});
addEventListener('blur', () => { letGo(); pauseGame(); });
document.addEventListener('visibilitychange', () => { letGo(); if (document.hidden) pauseGame(); });

function pauseGame() {
  if (state !== 'playing') return;
  state = 'paused';
  stick = null;
  pauseBox.hidden = false;
  sound.hush(true);
  if (usedKeys) resumeButton.focus({ preventScroll: true });
}

function resumeGame() {
  if (state !== 'paused') return;
  state = 'playing';
  pace = 0.2;                 // ease back in, like after picking an upgrade
  pauseBox.hidden = true;
  resumeButton.blur();
  sound.hush(false);
}
resumeButton.addEventListener('click', resumeGame);

function showMute() {
  muteButton.classList.toggle('off', sound.muted);
  muteButton.setAttribute('aria-label', sound.muted ? 'Turn sound on' : 'Turn sound off');
  muteButton.title = muteButton.getAttribute('aria-label');
}
muteButton.addEventListener('click', () => {
  sound.setMuted(!sound.muted);
  showMute();
  sound.chime(0);
  muteButton.blur();          // so Space and Enter don't press it again by accident
  if (state === 'paused' && usedKeys) resumeButton.focus({ preventScroll: true });
});
showMute();

canvas.addEventListener('pointerdown', e => {
  if (stick || e.button !== 0) return;
  usedKeys = false;
  stick = { id: e.pointerId, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY };
  try { canvas.setPointerCapture(e.pointerId); } catch {}
});
canvas.addEventListener('pointermove', e => {
  if (!stick || e.pointerId !== stick.id) return;
  stick.x = e.clientX;
  stick.y = e.clientY;
  const dx = stick.x - stick.x0, dy = stick.y - stick.y0, d = Math.hypot(dx, dy);
  if (d > STICK) {            // the starting point trails the finger, so turning back is instant
    stick.x0 = stick.x - dx / d * STICK;
    stick.y0 = stick.y - dy / d * STICK;
  }
  if (state === 'ready' && d > 6) start();
});
for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  canvas.addEventListener(type, e => { if (stick && e.pointerId === stick.id) stick = null; });
}
document.addEventListener('touchmove', e => e.preventDefault(), { passive: false });
document.addEventListener('contextmenu', e => e.preventDefault());

function wantedMove() {
  let x = 0, y = 0;
  for (const code of held) {
    const k = KEYS[code];
    if (k === 'left') x = x === 1 ? 0 : -1;
    if (k === 'right') x = x === -1 ? 0 : 1;
    if (k === 'up') y = y === 1 ? 0 : -1;
    if (k === 'down') y = y === -1 ? 0 : 1;
  }
  if (x || y) {
    const d = Math.hypot(x, y);
    return [x / d, y / d];
  }
  if (stick) {
    const dx = stick.x - stick.x0, dy = stick.y - stick.y0, d = Math.hypot(dx, dy);
    if (d > 5) {
      const power = Math.min(1, d / (STICK * 0.7));
      return [dx / d * power, dy / d * power];
    }
  }
  return [0, 0];
}

// ---------- Game flow ----------
let best = Number(recall('best')) || 0;
if (best) {
  bestLine.textContent = 'Best ' + formatTime(best);
  bestLine.hidden = false;
}

function saveBest() {
  const beaten = Math.floor(time) > Math.floor(best);
  if (time > best) { best = time; remember('best', best.toFixed(2)); }
  record.textContent = beaten ? 'New best!' : 'Best ' + formatTime(best);
  record.className = beaten ? 'new' : '';
}

const sideOf = x => x / W * 1.2 - 0.6;   // sounds come from where they happen

function start() {
  state = 'playing';
  time = 0;
  shownSecond = -1;
  hearts = HEARTS;
  safe = freeze = shake = flash = 0;
  spawnDebt = 2;
  sides = [];
  shotWait = 0.3;
  bugs = [];
  shots = [];
  bits = [];
  rings = [];
  flashes = [];
  splats = [];
  blasts = [];
  gems = [];
  arcs = [];
  strikes = [];
  for (const id in UPGRADES) has[id] = 0;
  level = gemCount = zapWait = 0;
  pace = 1;
  showGems();
  pickBox.hidden = true;
  bossCount = 0;
  bossLeft = -1;
  warned = false;
  Object.assign(robot, { x: W / 2, y: H / 2, vx: 0, vy: 0, kick: 0, fear: 0 });
  overBox.hidden = true;
  document.body.className = 'playing';
  showHearts();
}

function finish() {
  state = 'over';
  result.textContent = formatTime(time);
  overBox.hidden = false;
  document.body.className = 'over';
  if (usedKeys) again.focus({ preventScroll: true });   // so Enter or Space plays again
}

again.addEventListener('click', () => { letGo(); again.blur(); start(); });

function showHearts() {
  heartIcons.forEach((icon, i) => icon.classList.toggle('lost', i >= hearts));
  heartsBox.setAttribute('aria-label', hearts + (hearts === 1 ? ' heart left' : ' hearts left'));
}

// ---------- Gems and picking upgrades ----------
function showGems() {
  gemFill.style.transform = 'scaleX(' + Math.min(1, gemCount / gemsNeeded(level)) + ')';
}

function moveGems(dt) {
  const reach = GEM_REACH * 1.45 ** has.magnet;
  const everything = level === 0 && time > 10;         // makes sure the first upgrade is never late
  if (gems.length > 110) gems[0].pulled = true;
  for (const g of gems) {
    const dx = robot.x - g.x, dy = robot.y - g.y, d = Math.hypot(dx, dy) || 1;
    g.age += dt;
    if (!g.pulled && g.age > 0.25 && (d < reach || everything)) g.pulled = true;
    if (g.pulled) {
      g.speed += 1100 * dt;
      const go = Math.min(g.speed * dt, d);
      g.x += dx / d * go;
      g.y += dy / d * go;
      if (d < 26) {
        g.taken = true;
        gemCount++;
        sound.chime(sideOf(g.x));
        robot.charge = 1;
        burst(g.x, g.y, GEM_COLOR, 3, 150);
      }
    } else {
      const slow = Math.exp(-5 * dt);
      g.x = clamp(g.x + g.vx * dt, 24, W - 24);
      g.y = clamp(g.y + g.vy * dt, 24, H - 24);
      g.vx *= slow;
      g.vy *= slow;
    }
  }
  const before = gems.length;
  gems = gems.filter(g => !g.taken);
  if (gems.length !== before) showGems();
  if (gemCount >= gemsNeeded(level)) offerUpgrades();
}

function offerUpgrades() {
  let ids = Object.keys(UPGRADES).filter(id => has[id] < UPGRADES[id].max && (id !== 'heart' || (hearts < HEARTS && Math.random() < 0.6)));
  if (level === 0) ids = ['rapid', 'multi', 'saws', 'zap'];   // start with something that hits bugs
  for (let i = ids.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [ids[i], ids[j]] = [ids[j], ids[i]];
  }
  gemCount -= gemsNeeded(level);
  level++;
  showGems();
  offers = ids.slice(0, 3);
  if (!offers.length) return;
  state = 'picking';
  offeredAt = performance.now();
  stick = null;
  cardsBox.replaceChildren(...offers.map((id, i) => {
    const up = UPGRADES[id], next = has[id] + 1, card = document.createElement('button');
    const text = (tag, words) => {
      const el = document.createElement('span');
      el.className = tag;
      el.textContent = words;
      return el;
    };
    card.type = 'button';
    card.className = 'card';
    card.style.setProperty('--tint', up.tint);
    card.append(paintIcon(id), text('name', up.name), text('what', up.what(next)),
      text('rank', id === 'heart' ? 'Heal' : next === 1 ? 'New' : 'Level ' + next));
    card.addEventListener('click', () => {
      if (performance.now() - offeredAt > 300) choose(i);   // so a stray tap doesn't pick for you
    });
    return card;
  }));
  pickBox.hidden = false;
  if (usedKeys) cardsBox.children[0].focus({ preventScroll: true });
}

function choose(i) {
  const id = offers[i];
  if (state !== 'picking' || !id) return;
  if (id === 'heart') { hearts = Math.min(HEARTS, hearts + 1); showHearts(); }
  else has[id]++;
  offers = [];
  pickBox.hidden = true;
  if (document.activeElement) document.activeElement.blur();
  state = 'playing';
  pace = 0.2;                 // ease back in, so nobody gets caught off guard
  const color = UPGRADES[id].tint;
  rings.push({ x: robot.x, y: robot.y, r: 30, grow: 330, life: 0.5, max: 0.5, color });
  flashes.push({ x: robot.x, y: robot.y, r: 330, life: 0.6, max: 0.6, color });
  burst(robot.x, robot.y, color, 14, 320);
}

function pickWithKeys(e) {
  const cards = [...cardsBox.children], at = cards.indexOf(document.activeElement);
  const number = /^(?:Digit|Numpad)([123])$/.exec(e.code);
  if (number && cards[number[1] - 1]) cards[number[1] - 1].click();
  const way = { left: -1, up: -1, right: 1, down: 1 }[KEYS[e.code]];
  if (way) cards[at < 0 ? 0 : (at + way + cards.length) % cards.length].focus();
}

// ---------- Bugs ----------
function addBug(kind) {
  if (bugs.length >= MAX_BUGS) return null;
  if (!kind) {
    const luck = Math.random();
    kind = luck < bigChance(time) ? 'big' : luck < bigChance(time) + fastChance(time) ? 'fast' : 'small';
    if (kind === 'big' && bugs.filter(b => b.kind === 'big').length >= 9) kind = 'small';
  }
  let health = bugHealth(time), size = rand(0.82, 1.18) * Math.min(1.35, 1 + 0.08 * (health - 1));
  let speed = bugSpeed(time) * rand(0.85, 1.15) / Math.sqrt(size), mass = 1, look = Math.floor(Math.random() * SMALL_LOOKS);
  if (kind === 'fast') { health = 1; size = 0.8; speed = fastSpeed(time) * rand(0.92, 1.06); mass = 0.8; look = FAST_LOOK; }
  if (kind === 'big') { health = bigHealth(time); size = rand(1.85, 2.1); speed = bugSpeed(time) * 0.55; mass = 4; look = BIG_LOOK; }
  if (kind === 'boss') { health = bossHealth(bossCount); size = Math.min(4.4 + bossCount * 0.15, 5.2); speed = 58 + bossCount * 6; mass = 15; look = BOSS_LOOKS[(bossCount - 1) % BOSS_LOOKS.length]; }

  const out = 17 * size + 18;
  let x, y, tries = 0;
  if (kind === 'boss') {      // walks in from the far side, so there is time to get ready
    [[-out, H / 2], [W + out, H / 2], [W / 2, -out], [W / 2, H + out]].forEach(([sx, sy], i) => {
      if (!i || Math.hypot(sx - robot.x, sy - robot.y) > Math.hypot(x - robot.x, y - robot.y)) { x = sx; y = sy; }
    });
  } else {
    if (!sides.length) sides = [0, 1, 2, 3].sort(() => Math.random() - 0.5);   // every side gets a turn
    const side = sides.pop();
    do {
      x = side === 0 ? -out : side === 1 ? W + out : rand(0, W);
      y = side === 2 ? -out : side === 3 ? H + out : rand(0, H);
    } while (Math.hypot(x - robot.x, y - robot.y) < (kind === 'fast' ? 260 : 190) && ++tries < 12);
  }
  const bug = {
    kind, x, y, r: 17 * size, size, speed, mass, look,
    angle: Math.atan2(robot.y - y, robot.x - x),
    ahead: kind === 'fast' ? 0.5 : rand(0, 0.9),       // some bugs head for where the robot is going
    phase: rand(0, 7), step: rand(0, 7),
    px: 0, py: 0,             // push from a hit
    health, full: health,
    broken: false,            // big ones lose their shell halfway
    hurt: 0, sawWait: 0,      // flashing after a hit, and time until a saw can cut it again
    hit: 0, hitFor: HIT_TIME, hitAngle: 0,             // flashing, about to burst
    stun: 0, spin: 0,         // tumbling after a blast
    mode: 'enter', timer: 0, turns: 0, rank: bossCount,   // only bosses use these
  };
  bugs.push(bug);
  return bug;
}

// ---------- Bosses ----------
function watchForBoss() {
  const due = BOSS_EVERY * (bossCount + 1);
  if (!warned && time > due - 2.4) {
    warned = true;
  }
  if (time >= due) {
    bossCount++;
    warned = false;
    if (bugs.length >= MAX_BUGS) bugs.splice(bugs.findIndex(b => b.kind === 'small'), 1);
    const boss = addBug('boss');
    sound.rumble();
    bossLook = boss.look;
    bossTrail = 1;
    bossSlide = 0;
  }
  let left = 0, full = 0;
  for (const b of bugs) if (b.kind === 'boss') { left += Math.max(0, b.health); full += b.full; }
  bossLeft = full ? left / full : -1;
}

// Decides what a boss does and returns how fast it moves right now.
function bossMind(b, dt) {
  const to = Math.atan2(robot.y - b.y, robot.x - b.x);
  const next = (mode, timer) => { b.mode = mode; b.timer = timer; };
  b.timer -= dt;
  if (b.mode === 'enter') {
    b.angle = turnTo(b.angle, to, dt * 3);
    if (b.x > b.r * 0.7 && b.y > b.r * 0.7 && b.x < W - b.r * 0.7 && b.y < H - b.r * 0.7) { next('walk', 1.4); shake = Math.max(shake, 0.6); }
    return 210;
  }
  if (b.mode === 'walk') {
    b.angle = turnTo(b.angle, to, dt * 2.2);
    if (b.timer < 0) {
      b.turns++;
      if (b.rank > 1 && b.turns % 3 === 2) next('brood', 0.8);
      else next('aim', Math.max(0.75, 1 - b.rank * 0.05));
    }
    return b.speed;
  }
  if (b.mode === 'aim') {     // shows its path before charging, and stops turning just before it goes
    if (b.timer > 0.32) b.angle = turnTo(b.angle, to, dt * 8);
    if (b.timer < 0) next('charge', 0.75);
    return 0;
  }
  if (b.mode === 'charge') {
    if (b.timer < 0) next('rest', 0.9);
    return CHARGE_SPEED;
  }
  if (b.mode === 'brood') {   // later bosses throw out fast bugs
    if (b.timer < 0) {
      for (let i = 0; i < 3 + b.rank; i++) {
        const kid = addBug('fast'), a = b.angle + Math.PI + (i / (2 + b.rank) - 0.5) * 3.6;
        if (!kid) break;
        Object.assign(kid, { x: b.x + Math.cos(a) * b.r, y: b.y + Math.sin(a) * b.r, angle: a, px: Math.cos(a) * 620, py: Math.sin(a) * 620, stun: 0.5, spin: 14 });
      }
      rings.push({ x: b.x, y: b.y, r: b.r, grow: 300, life: 0.35, max: 0.35, color: BUG_LOOKS[b.look].main });
      next('walk', 2.2);
    }
    return 0;
  }
  if (b.timer < 0) next('walk', 2);                    // catching its breath after a charge
  return 0;
}

function keepBossInside(b) {
  if (b.kind !== 'boss' || b.mode === 'enter') return;
  const x = clamp(b.x, b.r * 0.6, W - b.r * 0.6), y = clamp(b.y, b.r * 0.6, H - b.r * 0.6);
  if (b.mode === 'charge' && (x !== b.x || y !== b.y)) {   // slams into the wall
    b.mode = 'rest';
    b.timer = 1.2;
    shake = Math.max(shake, 0.6);
    burst(x + Math.cos(b.angle) * b.r, y + Math.sin(b.angle) * b.r, '#ffe0b0', 14, 340, b.angle + Math.PI, 1.3);
  }
  b.x = x;
  b.y = y;
}

function explodeBoss(b) {
  const { main: color, light } = BUG_LOOKS[b.look];
  shake = 1;
  freeze = 0.08;
  blasts.push({ x: b.x, y: b.y, r: 40, reach: 560, power: 1000, harm: 4, color, reached: new Set([b]) });
  flashes.push({ x: b.x, y: b.y, r: 620, life: 1, max: 1, color });
  flashes.push({ x: b.x, y: b.y, r: 420, life: 0.5, max: 0.5, color: '#fff0d0' });
  burst(b.x, b.y, color, 46, 720);
  burst(b.x, b.y, light, 22, 520);
  burst(b.x, b.y, GOLD, 22, 620);
  for (let i = 0; i < 7; i++) {
    const at = i / 7 * Math.PI * 2, d = i ? rand(50, 120) : 0;
    splats.push({ x: b.x + Math.cos(at) * d, y: b.y + Math.sin(at) * d, angle: at, size: i ? rand(1, 1.7) : 2.6, look: b.look, shape: i % 3, age: 0 });
  }
}

// ---------- Hitting bugs ----------
function hitBug(bug, angle, power = 1) {  // flash white and get knocked back, then burst a moment later
  bug.health -= power;
  if (bug.health <= 0) {
    bug.hit = bug.hitFor = bug.kind === 'boss' ? 1 : HIT_TIME;
    if (bug.kind === 'boss') { shake = Math.max(shake, 0.7); freeze = 0.12; }
  } else bug.hurt = HIT_TIME;
  bug.hitAngle = angle;
  bug.px += Math.cos(angle) * KNOCKBACK / bug.mass;
  bug.py += Math.sin(angle) * KNOCKBACK / bug.mass;
  const x = bug.x - Math.cos(angle) * bug.r, y = bug.y - Math.sin(angle) * bug.r;
  bits.push({ x, y, vx: 0, vy: 0, r: 13, life: 0.1, max: 0.1, color: GOLD });
  flashes.push({ x, y, r: 130, life: 0.14, max: 0.14, color: '#fff0c8' });
  const shelled = bug.kind === 'big' && !bug.broken;
  burst(x, y, shelled ? '#cfe0ff' : GOLD, shelled ? 7 : 4, shelled ? 340 : 260, angle + Math.PI, 0.9);
  if (shelled && bug.health <= bug.full / 2) {         // the shell cracks open, and now it's angry
    bug.broken = true;
    bug.speed *= 1.7;
    rings.push({ x: bug.x, y: bug.y, r: bug.r, grow: 260, life: 0.3, max: 0.3, color: '#cfe0ff' });
    burst(bug.x, bug.y, '#8fa6cc', 14, 420);
    shake = Math.max(shake, 0.35);
  }
}

function popBug(bug) {
  const { main: color, light } = BUG_LOOKS[bug.look], { x, y, hitAngle } = bug;
  bug.dead = true;
  rings.push({ x, y, r: bug.r * 0.7, grow: 210, life: 0.26, max: 0.26, color });
  flashes.push({ x, y, r: 200, life: 0.45, max: 0.45, color });
  burst(x, y, color, 10, 400, hitAngle, 0.8);          // most bits fly on the way the shot was going
  burst(x, y, color, 6, 220);
  burst(x, y, light, 3, 300, hitAngle, 1.2);
  splats.push({
    x: x + Math.cos(hitAngle) * 5, y: y + Math.sin(hitAngle) * 5,
    angle: hitAngle, size: Math.min(2.6, bug.size) * rand(0.85, 1.15), look: bug.look, shape: Math.floor(Math.random() * 3), age: 0,
  });
  sound.pop(sideOf(x), bug.size);
  if (bug.kind === 'boss') explodeBoss(bug);
  while (splats.length > 70) splats.shift();
  const count = bug.kind === 'boss' ? bossGems(bug.rank) : bug.kind === 'big' ? 4 : 1;
  for (let i = 0; i < count; i++) {
    const fling = bug.kind === 'boss' ? rand(120, 950) : count > 1 ? rand(100, 300) : 0, way = rand(0, 7);
    gems.push({
      x, y, vx: Math.cos(hitAngle) * 110 + rand(-70, 70) + Math.cos(way) * fling,
      vy: Math.sin(hitAngle) * 110 + rand(-70, 70) + Math.sin(way) * fling,
      speed: -60, age: bug.kind === 'boss' ? -0.6 : rand(0, 0.1), pulled: false,
    });
  }
  for (const b of bugs) {     // the burst nudges its neighbors
    if (b === bug || b.hit > 0) continue;
    const dx = b.x - x, dy = b.y - y, d = Math.hypot(dx, dy) || 1;
    if (d < 80) { b.px += dx / d * (1 - d / 80) * 150; b.py += dy / d * (1 - d / 80) * 150; }
  }
}

function burst(x, y, color, count, speed, angle = 0, spread = Math.PI) {
  if (bits.length > 260) return;
  for (let i = 0; i < count; i++) {
    const a = angle + rand(-spread, spread), s = rand(0.25, 1) * speed, life = rand(0.3, 0.85);
    bits.push({ x, y, vx: Math.cos(a) * s, vy: Math.sin(a) * s, r: rand(2.5, 6), life, max: life, color });
  }
}

function moveBugs(dt) {
  const chasing = state === 'playing';
  for (const b of bugs) {
    let speed = b.speed;
    b.sawWait -= dt;
    if (b.hurt > 0) { b.hurt -= dt; if (b.mass < 3) speed = 0; }
    if (b.hit > 0) {
      speed = 0;
      b.hit -= dt;
      if (b.kind === 'boss' && Math.random() < dt * 16) {   // little explosions all over before the big one
        const at = rand(0, 7), d = rand(0.2, 0.9) * b.r, x = b.x + Math.cos(at) * d, y = b.y + Math.sin(at) * d;
        burst(x, y, Math.random() < 0.5 ? GOLD : BUG_LOOKS[b.look].main, 8, 330);
        flashes.push({ x, y, r: 190, life: 0.2, max: 0.2, color: '#fff0c8' });
        rings.push({ x, y, r: 8, grow: 240, life: 0.22, max: 0.22, color: '#fff0c8' });
        shake = Math.max(shake, 0.45);
      }
      if (b.hit <= 0) { popBug(b); continue; }
    } else if (b.stun > 0) {
      speed = 0;
      b.stun -= dt;
      b.angle += b.spin * Math.max(0, b.stun) * dt;
      b.step += dt * 9;       // legs kick in the air
    } else if (chasing && b.kind === 'boss') {
      speed = bossMind(b, dt);
    } else if (chasing) {
      const d = Math.hypot(robot.x - b.x, robot.y - b.y);
      const lead = b.ahead * Math.min(d / b.speed, 1.1);
      const to = Math.atan2(robot.y + robot.vy * lead - b.y, robot.x + robot.vx * lead - b.x);
      const weave = Math.sin(time * 4 + b.phase) * 0.35 * Math.min(1, d / 200);
      b.angle = turnTo(b.angle, to + weave, dt * (b.kind === 'fast' ? 2.6 : 6));   // fast ones can't corner
    } else {
      b.angle += Math.sin(b.step * 0.2 + b.phase) * dt;
    }
    b.x += (Math.cos(b.angle) * speed + b.px) * dt;
    b.y += (Math.sin(b.angle) * speed + b.py) * dt;
    const slow = Math.exp(-6 * dt);
    b.px *= slow;
    b.py *= slow;
    b.step += speed * dt * 0.16 / Math.max(1, b.size * 0.7);
    b.now = speed;
    keepBossInside(b);
  }
  // Bugs nudge each other apart, so a crowd stays readable.
  for (let i = 0; i < bugs.length; i++) {
    const a = bugs[i];
    for (let j = i + 1; j < bugs.length; j++) {
      const b = bugs[j], dx = b.x - a.x, dy = b.y - a.y, gap = (a.r + b.r) * 1.05;
      const d2 = dx * dx + dy * dy;
      if (d2 >= gap * gap || d2 === 0) continue;
      const d = Math.sqrt(d2), push = (gap - d) / d * Math.min(0.5, dt * 9) * 2 / (a.mass + b.mass);
      a.x -= dx * push * b.mass; a.y -= dy * push * b.mass;   // heavy bugs shove light ones aside
      b.x += dx * push * a.mass; b.y += dy * push * a.mass;
    }
  }
}

// ---------- Shooting ----------
function closestBug() {
  let best = null, bestD = Infinity;
  for (const b of bugs) {
    if (b.hit > 0) continue;
    if (b.x < -8 || b.y < -8 || b.x > W + 8 || b.y > H + 8) continue;
    const d = Math.hypot(b.x - robot.x, b.y - robot.y) - b.r;
    if (d < bestD) { bestD = d; best = b; }
  }
  return best;
}

function aimAndShoot(dt) {
  shotWait -= dt;
  robot.kick = Math.max(0, robot.kick - dt * 8);
  const bug = closestBug();
  if (!bug) { shotWait = Math.max(shotWait, 0); return; }
  const wait = Math.hypot(bug.x - robot.x, bug.y - robot.y) / SHOT_SPEED;
  const angle = Math.atan2(
    bug.y + Math.sin(bug.angle) * bug.speed * wait - robot.y - 8,
    bug.x + Math.cos(bug.angle) * bug.speed * wait - robot.x);
  robot.aim = turnTo(robot.aim, angle, dt * 22);
  if (shotWait > 0) return;
  shotWait += shotGap();
  sound.zap(sideOf(robot.x));
  robot.aim = angle;
  robot.kick = 1;
  for (let i = 0; i <= has.multi; i++) {               // extra shots fan out left and right
    const a = angle + Math.ceil(i / 2) * (i % 2 ? 1 : -1) * 0.17, c = Math.cos(a), s = Math.sin(a);
    shots.push({
      x: robot.x + c * 20, y: robot.y + 8 + s * 20, vx: c * SHOT_SPEED, vy: s * SHOT_SPEED,
      age: 0, pierce: has.pierce, went: null,
    });
  }
}

function moveShots(dt) {
  for (const s of shots) {
    const x0 = s.x, y0 = s.y, mx = s.vx * dt, my = s.vy * dt, len2 = mx * mx + my * my || 1;
    s.x += mx;
    s.y += my;
    s.age += dt;
    let hit = null, first = 2;
    for (const b of bugs) {   // check the whole path of this step, so fast shots never skip a bug
      if (b.dead || b.hit > 0 || (s.went && s.went.has(b))) continue;
      const k = clamp(((b.x - x0) * mx + (b.y - y0) * my) / len2, 0, 1);
      const dx = b.x - x0 - mx * k, dy = b.y - y0 - my * k, reach = b.r + 6;
      if (dx * dx + dy * dy < reach * reach && k < first) { first = k; hit = b; }
    }
    if (hit) {
      hitBug(hit, Math.atan2(s.vy, s.vx));
      if (s.pierce-- > 0) (s.went ||= new Set()).add(hit);
      else s.dead = true;
    }
    else if (s.x < -40 || s.y < -40 || s.x > W + 40 || s.y > H + 40) s.dead = true;
  }
}

function sawSpots() {
  const count = has.saws ? has.saws + 1 : 0;
  return Array.from({ length: count }, (_, i) => {
    const a = sawTurn + i / count * Math.PI * 2;
    return { x: robot.x + Math.cos(a) * SAW_ORBIT, y: robot.y + Math.sin(a) * SAW_ORBIT, a };
  });
}

function spinSaws(dt) {
  if (!has.saws) return;
  sawTurn += dt * (2.5 + has.saws * 0.15);
  for (const saw of sawSpots()) {
    for (const b of bugs) {
      if (b.hit > 0 || b.sawWait > 0 || Math.hypot(b.x - saw.x, b.y - saw.y) > b.r + SAW_SIZE) continue;
      b.sawWait = b.mass < 3 ? 0.4 : 0.2;
      hitBug(b, Math.atan2(b.y - robot.y, b.x - robot.x) + 0.5);
    }
  }
}

function throwLightning(dt) {
  for (const s of strikes) {  // each jump lands a moment after the one before
    s.wait -= dt;
    if (s.wait > 0) continue;
    s.done = true;
    const from = s.from || { x: robot.x, y: robot.y - 24 };
    arcs.push({ x0: from.x, y0: from.y, x1: s.bug.x, y1: s.bug.y, life: 0.24, max: 0.24 });
    flashes.push({ x: s.bug.x, y: s.bug.y, r: 170, life: 0.25, max: 0.25, color: ZAP_COLOR });
    burst(s.bug.x, s.bug.y, ZAP_COLOR, 4, 260);
    if (!s.bug.dead && !(s.bug.hit > 0)) hitBug(s.bug, Math.atan2(s.bug.y - from.y, s.bug.x - from.x), 1 + Math.floor(has.zap / 2));
  }
  strikes = strikes.filter(s => !s.done);
  if (!has.zap) return;
  zapWait -= dt;
  if (zapWait > 0) return;
  const hit = new Set();
  let from = null, x = robot.x, y = robot.y;
  for (let jump = 0; jump < 1 + has.zap * 2; jump++) {
    let next = null, best = jump ? 210 : 340;
    for (const b of bugs) {
      if (b.hit > 0 || hit.has(b) || b.x < 0 || b.y < 0 || b.x > W || b.y > H) continue;
      const d = Math.hypot(b.x - x, b.y - y);
      if (d < best) { best = d; next = b; }
    }
    if (!next) break;
    hit.add(next);
    strikes.push({ bug: next, from, wait: jump * 0.05 });
    from = next;
    x = next.x;
    y = next.y;
  }
  zapWait = hit.size ? zapGap() : 0.1;
}

function checkTouch() {
  if (safe > 0) return;
  for (const b of bugs) {
    if (b.dead || b.hit > 0 || Math.hypot(b.x - robot.x, b.y - robot.y) > b.r * 0.85 + ROBOT_SIZE * 0.8) continue;
    hearts--;
    showHearts();
    const away = Math.atan2(b.y - robot.y, b.x - robot.x);
    if (b.mass < 3) hitBug(b, away, Infinity);
    else { b.px += Math.cos(away) * 520; b.py += Math.sin(away) * 520; if (b.mode === 'charge') { b.mode = 'rest'; b.timer = 1; } }
    shake = 1;
    flash = 1;
    blasts.push({ x: robot.x, y: robot.y, r: 24, reach: BLAST_REACH, power: BLAST_POWER, harm: 0, color: '#4fe9d0', reached: new Set([b]) });
    if (hearts > 0) {
      safe = SAFE_TIME;
      freeze = 0.1;           // everything stops for a blink, so the hit lands
    } else {
      state = 'dying';
      saveBest();
      dyingFor = 0;
      freeze = 0.16;
      flashes.push({ x: robot.x, y: robot.y, r: 420, life: 0.7, max: 0.7, color: GOLD });
      burst(robot.x, robot.y, '#ffe9b0', 20, 380);
      burst(robot.x, robot.y, '#ff9d3c', 16, 300);
      burst(robot.x, robot.y, '#58f0d8', 10, 260);
      rings.push({ x: robot.x, y: robot.y, r: 20, grow: 420, life: 0.5, max: 0.5, color: '#ffffff' });
    }
    return;
  }
}

function moveBlasts(dt) {     // a ring of force that throws each bug as it passes
  for (const w of blasts) {
    w.r += (1250 - w.r * 1.9) * dt;
    for (const b of bugs) {
      const dx = b.x - w.x, dy = b.y - w.y, d = Math.hypot(dx, dy) || 1;
      if (d > w.r || w.reached.has(b)) continue;
      w.reached.add(b);
      if (w.harm && b.kind !== 'boss' && !(b.hit > 0)) hitBug(b, Math.atan2(dy, dx), w.harm);
      const push = ((1 - d / w.reach) * w.power + 260) / b.mass;
      b.px += dx / d * push;
      b.py += dy / d * push;
      if (b.kind === 'boss') continue;
      b.stun = 0.55;
      b.spin = rand(12, 26) * (Math.random() < 0.5 ? -1 : 1);
    }
  }
  blasts = blasts.filter(w => w.r < w.reach);
}

// ---------- One step ----------
function robotFeelings(dt) {  // lamp, lantern swing and mood, only for looks
  const alive = state === 'ready' || state === 'playing';
  const facing = Math.cos(robot.aim);
  const goal = Math.abs(facing) < 0.25 ? Math.sign(robot.side) || 1 : Math.sign(facing);
  robot.side += (goal - robot.side) * (1 - Math.exp(-11 * dt));

  let power = alive ? 1 : 0;  // the lamp stutters after a hit and dies with the robot
  if (alive && safe > SAFE_TIME - 0.55 && !calm.matches) power = Math.sin(safe * 48) > 0 ? 0.95 : 0.35;
  robot.lamp += (power - robot.lamp) * (1 - Math.exp(-(alive ? 14 : 5) * dt));

  robot.swingSpeed += ((-robot.vx * 0.0026 - robot.swing) * 90 - robot.swingSpeed * 5) * dt;
  robot.swing = clamp(robot.swing + robot.swingSpeed * dt, -1.1, 1.1);

  let near = Infinity;
  for (const b of bugs) near = Math.min(near, Math.hypot(b.x - robot.x, b.y - robot.y));
  robot.fear += ((near < 125 ? 1 : 0) - robot.fear) * (1 - Math.exp(-9 * dt));
}

function update(dt) {
  tick += dt;
  shake = Math.max(0, shake - dt * 2);
  flash = Math.max(0, flash - dt * 2.4);
  bossTrail += (Math.max(0, bossLeft) - bossTrail) * (1 - Math.exp(-4 * dt));
  bossSlide = Math.min(1, bossSlide + dt * 2.5);
  if (state === 'picking') return;
  if (freeze > 0) { freeze -= dt; return; }
  dt *= pace;
  pace = Math.min(1, pace + dt / pace * 1.6);
  robot.charge = Math.max(0, robot.charge - dt * 4);
  if (state === 'dying') {
    dyingFor += dt;
    if (dyingFor > 0.9) finish();
    dt *= 0.45;
  }

  robot.blink -= dt;
  if (robot.blink < -0.12) robot.blink = rand(1.5, 4);

  if (state === 'playing') {
    time += dt;
    safe = Math.max(0, safe - dt);
    const second = Math.floor(time);
    if (second !== shownSecond) { shownSecond = second; clock.textContent = formatTime(time); }

    const [mx, my] = wantedMove();
    const grip = 1 - Math.exp(-16 * dt);
    robot.vx += (mx * topSpeed() - robot.vx) * grip;
    robot.vy += (my * topSpeed() - robot.vy) * grip;
    const x = robot.x + robot.vx * dt, y = robot.y + robot.vy * dt, edge = ROBOT_SIZE + 5;
    robot.x = clamp(x, edge, W - edge);
    robot.y = clamp(y, edge + 26, H - edge - 9);
    if (robot.x !== x) robot.vx = 0;
    if (robot.y !== y) robot.vy = 0;
    hud.classList.toggle('faded', robot.y * scale < 75);   // never hide the robot behind the hearts
    robot.step += Math.hypot(robot.vx, robot.vy) * dt * 0.07;

    watchForBoss();
    spawnDebt += bugsPerSecond(time) * dt * (bossLeft >= 0 ? 0.65 : 1);   // a little less crowd during a boss
    while (spawnDebt >= 1) { spawnDebt--; addBug(); }

    aimAndShoot(dt);
    spinSaws(dt);
    throwLightning(dt);
  }
  const look = 1 - Math.exp(-12 * dt);
  robot.lookX += (Math.cos(robot.aim) * 3.5 - robot.lookX) * look;
  robot.lookY += (Math.sin(robot.aim) * 2.5 - robot.lookY) * look;

  robotFeelings(dt);

  moveBlasts(dt);
  moveBugs(dt);
  moveShots(dt);
  if (state === 'playing') checkTouch();
  if (state === 'playing') moveGems(dt);

  const drag = Math.exp(-4 * dt);
  for (const p of bits) {
    p.x += p.vx * dt; p.y += p.vy * dt;
    p.vx *= drag; p.vy *= drag;
    p.life -= dt;
  }
  for (const f of flashes) f.life -= dt;
  for (const a of arcs) a.life -= dt;
  arcs = arcs.filter(a => a.life > 0);
  for (const s of splats) s.age += dt;
  splats = splats.filter(s => s.age < SPLAT_TIME);
  for (const r of rings) { r.life -= dt; r.r += (r.grow || 130) * dt; }

  bits = bits.filter(p => p.life > 0);
  rings = rings.filter(r => r.life > 0);
  flashes = flashes.filter(f => f.life > 0);
  shots = shots.filter(s => !s.dead);
  bugs = bugs.filter(b => !b.dead && (state === 'playing' ||
    (b.x > -80 && b.y > -80 && b.x < W + 80 && b.y < H + 80)));
}

// If a device can't keep up, draw slightly less sharply instead of stuttering.
let slowFrames = 0;
function keepUp(ms) {
  if (state !== 'playing' || sharpest < 2 || dpr <= 1.35) return;
  slowFrames = Math.max(0, slowFrames + (ms > 24 && ms < 200 ? 1 : -1));
  if (slowFrames > 75) { sharpest = 1.35; resize(); }
}

for (const id in UPGRADES) has[id] = 0;
let last = performance.now();
function frame(now) {
  const dt = Math.min(Math.max(0, now - last) / 1000, 0.05);
  keepUp(now - last);
  last = now;
  if (state !== 'paused') {
    update(dt);
    draw();
  }
  requestAnimationFrame(frame);
}

addEventListener('resize', resize);
resize();

// A dress rehearsal. While the page is still fading in, draw one of everything for a few
// frames, so the first bug, shot or boss doesn't cause a hiccup later.
function rehearse(frames) {
  if (state !== 'ready') { last = performance.now(); return requestAnimationFrame(frame); }
  if (frames > 0) {
    shake = frames % 2;       // once shaking, once still
    draw();
    return requestAnimationFrame(() => rehearse(frames - 1));
  }
  bugs = []; shots = []; gems = []; splats = []; bits = []; rings = []; arcs = []; flashes = []; blasts = [];
  has.saws = robot.kick = shake = flash = safe = 0;
  bossLeft = -1;
  warned = false;
  last = performance.now();
  requestAnimationFrame(frame);
}

const at = i => ({ x: W * (0.1 + 0.8 * (i * 0.37 % 1)), y: H * (0.1 + 0.8 * (i * 0.61 % 1)) });
const cast = (look, i, more) => ({
  ...at(i), look, kind: 'small', mass: 1, size: 1, r: 17, angle: i, phase: i, step: i, health: 1, full: 1,
  hurt: 0, hit: 0, hitFor: 1, hitAngle: 0, mode: '', timer: 1, ...more,
});
BUG_LOOKS.forEach((_, look) => {
  const boss = look > BIG_LOOK && { kind: 'boss', mass: 15, r: 78 };
  const big = look === BIG_LOOK && { kind: 'big', mass: 4, r: 33 };
  const kind = boss || big || (look === FAST_LOOK ? { kind: 'fast' } : {});
  bugs.push(cast(look, look, { ...kind, mode: 'aim' }), cast(look, look + 27, { ...kind, mode: 'aim', timer: 0.1 }), cast(look, look + 36, { ...kind, mode: 'charge' }), cast(look, look + 9, { ...kind, hit: 0.5 }), cast(look, look + 18, { ...kind, hurt: 0.1 }));
  if (big) bugs.push(cast(look, 30, { ...big, health: 0.7 }), cast(look, 31, { ...big, broken: true }));
  for (let shape = 0; shape < 3; shape++) splats.push({ ...at(look * 3 + shape), angle: 0, size: 1, look, shape, age: 0.2 });
  bits.push({ ...at(look), r: 6, life: 1, max: 1, color: BUG_LOOKS[look].main }, { ...at(look), r: 6, life: 1, max: 1, color: BUG_LOOKS[look].light });
});
for (const color of [GOLD, GEM_COLOR, ZAP_COLOR, '#cfe0ff', '#fff0c8', '#fff0d0', '#ffe0b0', '#8fa6cc', ...Object.values(UPGRADES).map(u => u.tint)]) {
  bits.push({ ...at(3), r: 6, life: 1, max: 1, color });
  flashes.push({ ...at(5), r: 90, life: 1, max: 1, color });
}
shots = [{ ...at(2), vx: 1, vy: 0, age: 1 }];
gems = [{ ...at(4), age: 1 }];
rings = [{ ...at(6), r: 30, life: 1, max: 1, color: GOLD }];
blasts = [{ ...at(7), r: 60, reach: 300, color: '#4fe9d0' }];
arcs = [{ x0: 0, y0: 0, x1: W, y1: H, life: 1, max: 1 }];
has.saws = robot.kick = shake = flash = safe = 1;
bossLeft = 0.5;
warned = true;
rehearse(6);
