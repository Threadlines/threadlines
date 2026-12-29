'use strict';

// ---------- Numbers to play with ----------
const ROBOT_SPEED = 240;      // how fast the robot moves
const ROBOT_SIZE = 21;
const SHOT_GAP = 0.4;         // seconds between shots
const SHOT_SPEED = 760;
const HEARTS = 3;
const SAFE_TIME = 1.5;        // seconds of safety after losing a heart
const MAX_BUGS = 150;

// How the bugs get harder. t is the number of seconds survived.
// They come in rushes, about one every 15 seconds, with a breather in between.
const rush = t => 0.35 + 3.2 * Math.max(0, Math.sin(t * 0.42 - 0.6)) ** 2;
const bugsPerSecond = t => (1.5 + t * 0.012) * rush(t);
const bugSpeed = t => Math.min(105 + t * 0.4, 160);

const INK = '#102a2b';
const BUG_COLORS = ['#f4586c', '#e2609f', '#f58450'];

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
const calm = matchMedia('(prefers-reduced-motion: reduce)');

// ---------- State ----------
let W = 0, H = 0;             // size of the play area in game units
let scale = 1, dpr = 1;       // game units to screen pixels
let ground = null;
let bugSprites = [];

let state = 'ready';          // ready, playing, dying, over
let time = 0, shownSecond = -1;
let hearts = HEARTS;
let safe = 0, freeze = 0, shake = 0, flash = 0, dyingFor = 0;
let spawnDebt = 0, sides = [];
let shotWait = 0;
let bugs = [], shots = [], bits = [], rings = [];
const robot = { x: 0, y: 0, vx: 0, vy: 0, aim: 0, kick: 0, step: 0, blink: 2, lookX: 0, lookY: 0 };

const rand = (a, b) => a + Math.random() * (b - a);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const formatTime = s => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
function turnTo(from, to, amount) {
  const d = Math.atan2(Math.sin(to - from), Math.cos(to - from));
  return from + d * Math.min(1, amount);
}

// ---------- Window size ----------
function resize() {
  const w = Math.max(1, innerWidth), h = Math.max(1, innerHeight);
  const oldW = W, oldH = H;
  dpr = Math.min(devicePixelRatio || 1, 2);
  // Phones and laptops get a play area of about the same size, so both are equally hard.
  scale = clamp(Math.sqrt(w * h) / 900, 0.74, 1.5);
  W = w / scale;
  H = h / scale;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  if (oldW) {
    for (const o of [robot, ...bugs, ...shots]) { o.x *= W / oldW; o.y *= H / oldH; }
  } else {
    robot.x = W / 2;
    robot.y = H / 2;
  }
  drawGround();
  bugSprites = BUG_COLORS.map(drawBugSprite);
}

function drawGround() {
  ground = document.createElement('canvas');
  ground.width = canvas.width;
  ground.height = canvas.height;
  const g = ground.getContext('2d');
  const k = scale * dpr;
  g.scale(k, k);
  g.fillStyle = '#286058';
  g.fillRect(0, 0, W, H);

  let seed = 7;
  const r = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const area = W * H;
  for (let i = 0; i < area / 42000; i++) {            // soft patches
    g.fillStyle = i % 2 ? '#2b665c' : '#255a53';
    const x = r() * W, y = r() * H, s = 45 + r() * 75;
    g.beginPath();
    g.ellipse(x, y, s * 1.3, s * 0.8, r() * 3, 0, 7);
    g.fill();
    g.beginPath();
    g.ellipse(x + s, y + s * 0.4, s * 0.7, s * 0.55, r() * 3, 0, 7);
    g.fill();
  }
  g.lineCap = 'round';
  g.lineWidth = 3;
  g.strokeStyle = '#3b7f6d';
  for (let i = 0; i < area / 17000; i++) {            // grass
    const x = r() * W, y = r() * H, s = 6 + r() * 5;
    g.beginPath();
    g.moveTo(x, y); g.lineTo(x - s * 0.7, y - s);
    g.moveTo(x, y); g.lineTo(x, y - s * 1.4);
    g.moveTo(x, y); g.lineTo(x + s * 0.7, y - s);
    g.stroke();
  }
  for (let i = 0; i < area / 60000; i++) {            // pebbles
    const x = r() * W, y = r() * H, s = 4 + r() * 6;
    g.fillStyle = '#1e4b45';
    g.beginPath(); g.ellipse(x + 1, y + 3, s * 1.3, s, 0, 0, 7); g.fill();
    g.fillStyle = '#5b8f82';
    g.beginPath(); g.ellipse(x, y, s * 1.3, s, 0, 0, 7); g.fill();
  }
  const v = g.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.35, W / 2, H / 2, Math.hypot(W, H) * 0.55);
  v.addColorStop(0, 'rgba(8,30,34,0)');
  v.addColorStop(1, 'rgba(8,30,34,0.5)');
  g.fillStyle = v;
  g.fillRect(0, 0, W, H);
}

// The bug's body is drawn once and stamped many times, which keeps phones fast.
const SPRITE_R = 20;          // body size inside the stamp
const SPRITE_BOX = 72;
function drawBugSprite(color) {
  const c = document.createElement('canvas');
  const k = scale * dpr * 1.2;
  c.width = c.height = Math.ceil(SPRITE_BOX * k);
  const g = c.getContext('2d');
  g.scale(k, k);
  g.translate(SPRITE_BOX / 2, SPRITE_BOX / 2);
  g.lineCap = g.lineJoin = 'round';
  g.strokeStyle = INK;
  g.fillStyle = INK;
  g.lineWidth = 3;
  g.beginPath();                                       // feelers
  g.moveTo(20, -5); g.quadraticCurveTo(28, -7, 31, -14);
  g.moveTo(20, 5); g.quadraticCurveTo(28, 7, 31, 14);
  g.stroke();
  g.beginPath(); g.arc(17, 0, 10.5, 0, 7); g.fill();   // head
  g.beginPath(); g.ellipse(-3, 0, 21, 17, 0, 0, 7);    // shell
  g.fillStyle = color; g.fill(); g.stroke();
  g.save(); g.clip();
  g.fillStyle = 'rgba(255,255,255,0.22)';
  g.beginPath(); g.ellipse(-2, -11, 15, 7, 0, 0, 7); g.fill();
  g.fillStyle = INK;
  for (const [x, y, s] of [[2, -8, 3.4], [2, 8, 3.4], [-11, -7, 3], [-11, 7, 3]]) {
    g.beginPath(); g.arc(x, y, s, 0, 7); g.fill();
  }
  g.restore();
  g.lineWidth = 2.5;
  g.beginPath(); g.moveTo(-23, 0); g.lineTo(16, 0); g.stroke();
  g.fillStyle = '#fff7e0';                             // eyes
  g.beginPath(); g.arc(21, -5, 3.6, 0, 7); g.arc(21, 5, 3.6, 0, 7); g.fill();
  g.fillStyle = INK;
  g.beginPath(); g.arc(22.4, -4.6, 1.6, 0, 7); g.arc(22.4, 4.6, 1.6, 0, 7); g.fill();
  return c;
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
  if (e.metaKey || e.ctrlKey || e.altKey) { held.clear(); return; }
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
addEventListener('blur', letGo);
document.addEventListener('visibilitychange', letGo);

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
  Object.assign(robot, { x: W / 2, y: H / 2, vx: 0, vy: 0, kick: 0 });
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

// ---------- Bugs ----------
function addBug() {
  if (bugs.length >= MAX_BUGS) return;
  if (!sides.length) sides = [0, 1, 2, 3].sort(() => Math.random() - 0.5);   // every side gets a turn
  const side = sides.pop();
  let x, y, tries = 0;
  do {
    x = side === 0 ? -35 : side === 1 ? W + 35 : rand(0, W);
    y = side === 2 ? -35 : side === 3 ? H + 35 : rand(0, H);
  } while (Math.hypot(x - robot.x, y - robot.y) < 190 && ++tries < 12);
  const size = rand(0.82, 1.18);
  bugs.push({
    x, y, r: 17 * size, size,
    speed: bugSpeed(time) * rand(0.85, 1.15) / Math.sqrt(size),
    angle: Math.atan2(robot.y - y, robot.x - x),
    ahead: rand(0, 0.9),      // some bugs head for where the robot is going, not where it is
    phase: rand(0, 7), step: rand(0, 7),
    px: 0, py: 0,             // push from a hit
    look: Math.floor(Math.random() * BUG_COLORS.length),
  });
}

function popBug(bug) {
  bug.dead = true;
  rings.push({ x: bug.x, y: bug.y, r: bug.r * 0.7, life: 0.22, max: 0.22, color: '#fff3d0' });
  burst(bug.x, bug.y, BUG_COLORS[bug.look], 8, 210);
  burst(bug.x, bug.y, INK, 3, 150);
}

function burst(x, y, color, count, speed) {
  if (bits.length > 220) return;
  for (let i = 0; i < count; i++) {
    const a = rand(0, 6.28), s = rand(0.3, 1) * speed, life = rand(0.25, 0.55);
    bits.push({ x, y, vx: Math.cos(a) * s, vy: Math.sin(a) * s, r: rand(2.5, 6), life, max: life, color });
  }
}

function moveBugs(dt) {
  const chasing = state === 'playing';
  for (const b of bugs) {
    if (chasing) {
      const d = Math.hypot(robot.x - b.x, robot.y - b.y);
      const lead = b.ahead * Math.min(d / b.speed, 1.1);
      const to = Math.atan2(robot.y + robot.vy * lead - b.y, robot.x + robot.vx * lead - b.x);
      const weave = Math.sin(time * 4 + b.phase) * 0.35 * Math.min(1, d / 200);
      b.angle = turnTo(b.angle, to + weave, dt * 6);
    } else {
      b.angle += Math.sin(b.step * 0.2 + b.phase) * dt;
    }
    b.x += (Math.cos(b.angle) * b.speed + b.px) * dt;
    b.y += (Math.sin(b.angle) * b.speed + b.py) * dt;
    const slow = Math.exp(-6 * dt);
    b.px *= slow;
    b.py *= slow;
    b.step += b.speed * dt * 0.16;
  }
  // Bugs nudge each other apart, so a crowd stays readable.
  for (let i = 0; i < bugs.length; i++) {
    const a = bugs[i];
    for (let j = i + 1; j < bugs.length; j++) {
      const b = bugs[j], dx = b.x - a.x, dy = b.y - a.y, gap = (a.r + b.r) * 1.05;
      const d2 = dx * dx + dy * dy;
      if (d2 >= gap * gap || d2 === 0) continue;
      const d = Math.sqrt(d2), push = (gap - d) / d * Math.min(0.5, dt * 9);
      a.x -= dx * push; a.y -= dy * push;
      b.x += dx * push; b.y += dy * push;
    }
  }
}

// ---------- Shooting ----------
function closestBug() {
  let best = null, bestD = Infinity;
  for (const b of bugs) {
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
    bug.y + Math.sin(bug.angle) * bug.speed * wait - robot.y,
    bug.x + Math.cos(bug.angle) * bug.speed * wait - robot.x);
  robot.aim = turnTo(robot.aim, angle, dt * 22);
  if (shotWait > 0) return;
  shotWait += SHOT_GAP;
  robot.aim = angle;
  robot.kick = 1;
  const c = Math.cos(angle), s = Math.sin(angle);
  shots.push({ x: robot.x + c * 20, y: robot.y + s * 20, vx: c * SHOT_SPEED, vy: s * SHOT_SPEED });
}

function moveShots(dt) {
  for (const s of shots) {
    const x0 = s.x, y0 = s.y, mx = s.vx * dt, my = s.vy * dt, len2 = mx * mx + my * my || 1;
    s.x += mx;
    s.y += my;
    let hit = null, first = 2;
    for (const b of bugs) {   // check the whole path of this step, so fast shots never skip a bug
      if (b.dead) continue;
      const k = clamp(((b.x - x0) * mx + (b.y - y0) * my) / len2, 0, 1);
      const dx = b.x - x0 - mx * k, dy = b.y - y0 - my * k, reach = b.r + 6;
      if (dx * dx + dy * dy < reach * reach && k < first) { first = k; hit = b; }
    }
    if (hit) { popBug(hit); s.dead = true; }
    else if (s.x < -40 || s.y < -40 || s.x > W + 40 || s.y > H + 40) s.dead = true;
  }
}

function checkTouch() {
  if (safe > 0) return;
  for (const b of bugs) {
    if (b.dead || Math.hypot(b.x - robot.x, b.y - robot.y) > b.r * 0.85 + ROBOT_SIZE * 0.8) continue;
    hearts--;
    showHearts();
    popBug(b);
    shake = 1;
    if (hearts > 0) {
      safe = SAFE_TIME;
      freeze = 0.09;
      flash = 1;
      rings.push({ x: robot.x, y: robot.y, r: 30, grow: 500, life: 0.35, max: 0.35, color: '#ffffff' });
      for (const o of bugs) { // shove the crowd back to give the player a way out
        const dx = o.x - robot.x, dy = o.y - robot.y, d = Math.hypot(dx, dy) || 1;
        if (d < 230) { const p = (1 - d / 230) * 900 + 150; o.px += dx / d * p; o.py += dy / d * p; }
      }
    } else {
      state = 'dying';
      dyingFor = 0;
      flash = 1;
      freeze = 0.16;
      burst(robot.x, robot.y, '#fbf4e4', 18, 340);
      burst(robot.x, robot.y, '#ffb347', 14, 280);
      burst(robot.x, robot.y, '#7ff0df', 8, 240);
      rings.push({ x: robot.x, y: robot.y, r: 20, grow: 420, life: 0.5, max: 0.5, color: '#ffffff' });
    }
    return;
  }
}

// ---------- One step ----------
function update(dt) {
  shake = Math.max(0, shake - dt * 3);
  flash = Math.max(0, flash - dt * 3.5);
  if (freeze > 0) { freeze -= dt; return; }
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
    robot.vx += (mx * ROBOT_SPEED - robot.vx) * grip;
    robot.vy += (my * ROBOT_SPEED - robot.vy) * grip;
    const x = robot.x + robot.vx * dt, y = robot.y + robot.vy * dt, edge = ROBOT_SIZE + 5;
    robot.x = clamp(x, edge, W - edge);
    robot.y = clamp(y, edge + 14, H - edge);
    if (robot.x !== x) robot.vx = 0;
    if (robot.y !== y) robot.vy = 0;
    hud.classList.toggle('faded', robot.y * scale < 75);   // never hide the robot behind the hearts
    robot.step += Math.hypot(robot.vx, robot.vy) * dt * 0.07;

    spawnDebt += bugsPerSecond(time) * dt;
    while (spawnDebt >= 1) { spawnDebt--; addBug(); }

    aimAndShoot(dt);
  }
  const look = 1 - Math.exp(-12 * dt);
  robot.lookX += (Math.cos(robot.aim) * 3.5 - robot.lookX) * look;
  robot.lookY += (Math.sin(robot.aim) * 2.5 - robot.lookY) * look;

  moveBugs(dt);
  moveShots(dt);
  if (state === 'playing') checkTouch();

  const drag = Math.exp(-4 * dt);
  for (const p of bits) {
    p.x += p.vx * dt; p.y += p.vy * dt;
    p.vx *= drag; p.vy *= drag;
    p.life -= dt;
  }
  for (const r of rings) { r.life -= dt; r.r += (r.grow || 130) * dt; }

  bits = bits.filter(p => p.life > 0);
  rings = rings.filter(r => r.life > 0);
  shots = shots.filter(s => !s.dead);
  bugs = bugs.filter(b => !b.dead && (state === 'playing' ||
    (b.x > -80 && b.y > -80 && b.x < W + 80 && b.y < H + 80)));
}

// ---------- Drawing ----------
function drawBugs() {
  ctx.fillStyle = 'rgba(8,30,34,0.3)';
  ctx.beginPath();
  for (const b of bugs) {
    ctx.moveTo(b.x + b.r * 1.15, b.y + 6);
    ctx.ellipse(b.x, b.y + 6, b.r * 1.15, b.r, 0, 0, 7);
  }
  ctx.fill();

  ctx.strokeStyle = INK;      // all the legs in one go
  ctx.lineWidth = 3.4;
  ctx.beginPath();
  for (const b of bugs) {
    const c = Math.cos(b.angle), s = Math.sin(b.angle), r = b.r;
    for (let i = -1; i <= 1; i++) {
      for (let side = -1; side <= 1; side += 2) {
        const swing = Math.sin(b.step * 2 + i * 2.1 + (side > 0 ? Math.PI : 0)) * 0.28;
        const kx = (i * 0.62 + swing * 0.5) * r, ky = side * r * 1.12;
        const fx = (i * 0.95 + swing) * r, fy = side * r * 1.5;
        const hx = i * 0.45 * r, hy = side * r * 0.5;
        ctx.moveTo(b.x + hx * c - hy * s, b.y + hx * s + hy * c);
        ctx.lineTo(b.x + kx * c - ky * s, b.y + kx * s + ky * c);
        ctx.lineTo(b.x + fx * c - fy * s, b.y + fx * s + fy * c);
      }
    }
  }
  ctx.stroke();

  for (const b of bugs) {
    const box = SPRITE_BOX * b.r / SPRITE_R;
    ctx.save();
    ctx.translate(b.x, b.y);
    ctx.rotate(b.angle);
    ctx.drawImage(bugSprites[b.look], -box / 2, -box / 2, box, box);
    ctx.restore();
  }
}

function drawShots() {
  if (!shots.length) return;
  ctx.beginPath();
  for (const s of shots) {
    ctx.moveTo(s.x - s.vx * 0.024, s.y - s.vy * 0.024);
    ctx.lineTo(s.x, s.y);
  }
  ctx.strokeStyle = '#ffa733'; ctx.lineWidth = 11; ctx.stroke();
  ctx.strokeStyle = '#fff6cf'; ctx.lineWidth = 5.5; ctx.stroke();
}

function roundBox(x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawArm() {
  ctx.save();
  ctx.translate(0, 5);
  ctx.rotate(robot.aim);
  const out = 15 - robot.kick * 6;
  roundBox(out, -6.5, 19, 13, 4);
  ctx.fillStyle = '#ffb347'; ctx.fill(); ctx.stroke();
  if (robot.kick > 0.55) {
    ctx.fillStyle = '#fff6cf';
    ctx.beginPath(); ctx.arc(out + 25, 0, 11 * robot.kick, 0, 7); ctx.fill();
  }
  ctx.restore();
}

function drawRobot() {
  if (state === 'dying' || state === 'over') return;
  const moving = Math.min(1, Math.hypot(robot.vx, robot.vy) / ROBOT_SPEED);
  const bob = Math.abs(Math.sin(robot.step * 1.6)) * 3 * moving;
  const step = Math.sin(robot.step * 1.6) * 4 * moving;

  ctx.fillStyle = 'rgba(8,30,34,0.35)';
  ctx.beginPath(); ctx.ellipse(robot.x, robot.y + 23, 21, 8, 0, 0, 7); ctx.fill();

  if (safe > 0) {             // a shield ring shows how long the safety lasts
    ctx.strokeStyle = '#a9fff2';
    ctx.lineWidth = 3.5;
    ctx.beginPath();
    ctx.arc(robot.x, robot.y, 37, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * safe / SAFE_TIME);
    ctx.stroke();
    if (Math.floor(safe * 11) % 2) ctx.globalAlpha = 0.45;
  }

  ctx.save();
  ctx.translate(robot.x, robot.y);
  ctx.strokeStyle = INK;
  ctx.lineWidth = 3;

  ctx.fillStyle = '#ffb347';  // feet
  roundBox(-15, 14 + Math.min(0, step), 12, 10, 4); ctx.fill(); ctx.stroke();
  roundBox(3, 14 + Math.min(0, -step), 12, 10, 4); ctx.fill(); ctx.stroke();

  ctx.translate(0, -bob);
  ctx.rotate(robot.vx / ROBOT_SPEED * 0.13);
  const armBehind = Math.sin(robot.aim) < -0.2;
  if (armBehind) drawArm();

  const sway = -robot.vx / ROBOT_SPEED * 5;            // antenna
  ctx.beginPath(); ctx.moveTo(0, -20); ctx.quadraticCurveTo(0, -27, sway, -31); ctx.stroke();
  ctx.fillStyle = '#ff5a6e';
  ctx.beginPath(); ctx.arc(sway, -32, 4.5, 0, 7); ctx.fill(); ctx.stroke();

  roundBox(-20, -21, 40, 38, 12);                      // body
  ctx.fillStyle = '#fbf4e4'; ctx.fill(); ctx.stroke();
  roundBox(-14.5, -14.5, 29, 18, 7);                   // face
  ctx.fillStyle = '#173a40'; ctx.fill();
  ctx.fillStyle = '#7ff0df';
  const open = robot.blink < 0 ? 0.8 : 4.4;
  ctx.beginPath();
  ctx.ellipse(-5.5 + robot.lookX, -5.5 + robot.lookY, 3.2, open, 0, 0, 7);
  ctx.ellipse(5.5 + robot.lookX, -5.5 + robot.lookY, 3.2, open, 0, 0, 7);
  ctx.fill();
  ctx.fillStyle = '#e4d5b5';
  roundBox(-8, 8, 16, 4, 2); ctx.fill();

  if (!armBehind) drawArm();
  ctx.restore();
  ctx.globalAlpha = 1;
}

function drawEffects() {
  for (const p of bits) {
    ctx.fillStyle = p.color;
    ctx.beginPath(); ctx.arc(p.x, p.y, p.r * Math.min(1, p.life / p.max * 1.6), 0, 7); ctx.fill();
  }
  for (const r of rings) {
    const k = r.life / r.max;
    ctx.globalAlpha = k;
    ctx.strokeStyle = r.color;
    ctx.lineWidth = 2 + 7 * k;
    ctx.beginPath(); ctx.arc(r.x, r.y, r.r, 0, 7); ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

function draw() {
  const k = scale * dpr;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(ground, 0, 0);
  const s = calm.matches ? 0 : shake * shake * 11;
  ctx.setTransform(k, 0, 0, k, rand(-s, s) * k, rand(-s, s) * k);
  ctx.lineCap = ctx.lineJoin = 'round';
  drawBugs();
  drawShots();
  drawRobot();
  drawEffects();

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (flash > 0) {
    ctx.fillStyle = 'rgba(255,70,90,' + flash * 0.3 + ')';
    ctx.fillRect(0, 0, innerWidth, innerHeight);
  }
  if (stick && state === 'playing') {
    ctx.fillStyle = 'rgba(251,244,228,0.12)';
    ctx.strokeStyle = 'rgba(251,244,228,0.35)';
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(stick.x0, stick.y0, STICK, 0, 7); ctx.fill(); ctx.stroke();
    ctx.fillStyle = 'rgba(251,244,228,0.45)';
    ctx.beginPath(); ctx.arc(stick.x, stick.y, 22, 0, 7); ctx.fill();
  }
}

let last = performance.now();
function frame(now) {
  const dt = Math.min(Math.max(0, now - last) / 1000, 0.05);
  last = now;
  update(dt);
  draw();
  requestAnimationFrame(frame);
}

addEventListener('resize', resize);
resize();
requestAnimationFrame(frame);
