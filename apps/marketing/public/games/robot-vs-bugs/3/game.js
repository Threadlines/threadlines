'use strict';

// ---------- Numbers to play with ----------
const ROBOT_SPEED = 240;      // how fast the robot moves
const ROBOT_SIZE = 21;
const SHOT_GAP = 0.4;         // seconds between shots
const SHOT_SPEED = 760;
const HEARTS = 3;
const SAFE_TIME = 1.5;        // seconds of safety after losing a heart
const MAX_BUGS = 150;
const HIT_TIME = 0.11;        // seconds a bug flashes white before it bursts
const KNOCKBACK = 360;        // how hard a shot shoves a bug
const BLAST_REACH = 340;      // how far the blast goes when the robot is hurt
const BLAST_POWER = 1150;

// How the bugs get harder. t is the number of seconds survived.
// They come in rushes, about one every 15 seconds, with a breather in between.
const rush = t => 0.35 + 3.2 * Math.max(0, Math.sin(t * 0.42 - 0.6)) ** 2;
const bugsPerSecond = t => (1.5 + t * 0.012) * rush(t);
const bugSpeed = t => Math.min(105 + t * 0.4, 160);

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

let state = 'ready';          // ready, playing, dying, over
let time = 0, shownSecond = -1;
let hearts = HEARTS;
let safe = 0, freeze = 0, shake = 0, flash = 0, dyingFor = 0;
let spawnDebt = 0, sides = [];
let shotWait = 0;
let bugs = [], shots = [], bits = [], rings = [], flashes = [], splats = [], blasts = [];
let tick = 0;                 // keeps running, for swaying and glowing
const robot = { x: 0, y: 0, vx: 0, vy: 0, aim: 0, kick: 0, step: 0, blink: 2, lookX: 0, lookY: 0,
  side: 1, lamp: 0, swing: 0, swingSpeed: 0, fear: 0 };

const rand = (a, b) => a + Math.random() * (b - a);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const formatTime = s => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
function turnTo(from, to, amount) {
  const d = Math.atan2(Math.sin(to - from), Math.cos(to - from));
  return from + d * Math.min(1, amount);
}

// ---------- Window size ----------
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
    for (const o of [robot, ...bugs, ...shots, ...splats]) { o.x *= W / oldW; o.y *= H / oldH; }
  } else {
    robot.x = W / 2;
    robot.y = H / 2;
  }
  // Painting the garden takes a moment, so wait until the window stops changing.
  clearTimeout(repaint);
  if (ground) { draw(); repaint = setTimeout(paintArt, 150); }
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
  flashes = [];
  splats = [];
  blasts = [];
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
    hit: 0, hitAngle: 0,      // flashing, about to burst
    stun: 0, spin: 0,         // tumbling after a blast
    look: Math.floor(Math.random() * BUG_LOOKS.length),
  });
}

function hitBug(bug, angle) {  // flash white and get knocked back, then burst a moment later
  bug.hit = HIT_TIME;
  bug.hitAngle = angle;
  bug.px += Math.cos(angle) * KNOCKBACK;
  bug.py += Math.sin(angle) * KNOCKBACK;
  const x = bug.x - Math.cos(angle) * bug.r, y = bug.y - Math.sin(angle) * bug.r;
  bits.push({ x, y, vx: 0, vy: 0, r: 13, life: 0.1, max: 0.1, color: GOLD });
  flashes.push({ x, y, r: 130, life: 0.14, max: 0.14, color: '#fff0c8' });
  burst(x, y, GOLD, 4, 260, angle + Math.PI, 0.9);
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
    angle: hitAngle, size: bug.size * rand(0.85, 1.15), look: bug.look, shape: Math.floor(Math.random() * 3), age: 0,
  });
  if (splats.length > 70) splats.shift();
  for (const b of bugs) {     // the burst nudges its neighbors
    if (b === bug || b.hit > 0) continue;
    const dx = b.x - x, dy = b.y - y, d = Math.hypot(dx, dy) || 1;
    if (d < 80) { b.px += dx / d * (1 - d / 80) * 150; b.py += dy / d * (1 - d / 80) * 150; }
  }
}

function burst(x, y, color, count, speed, angle = 0, spread = Math.PI) {
  if (bits.length > 220) return;
  for (let i = 0; i < count; i++) {
    const a = angle + rand(-spread, spread), s = rand(0.25, 1) * speed, life = rand(0.3, 0.85);
    bits.push({ x, y, vx: Math.cos(a) * s, vy: Math.sin(a) * s, r: rand(2.5, 6), life, max: life, color });
  }
}

function moveBugs(dt) {
  const chasing = state === 'playing';
  for (const b of bugs) {
    let speed = b.speed;
    if (b.hit > 0) {
      speed = 0;
      b.hit -= dt;
      if (b.hit <= 0) { popBug(b); continue; }
    } else if (b.stun > 0) {
      speed = 0;
      b.stun -= dt;
      b.angle += b.spin * Math.max(0, b.stun) * dt;
      b.step += dt * 9;       // legs kick in the air
    } else if (chasing) {
      const d = Math.hypot(robot.x - b.x, robot.y - b.y);
      const lead = b.ahead * Math.min(d / b.speed, 1.1);
      const to = Math.atan2(robot.y + robot.vy * lead - b.y, robot.x + robot.vx * lead - b.x);
      const weave = Math.sin(time * 4 + b.phase) * 0.35 * Math.min(1, d / 200);
      b.angle = turnTo(b.angle, to + weave, dt * 6);
    } else {
      b.angle += Math.sin(b.step * 0.2 + b.phase) * dt;
    }
    b.x += (Math.cos(b.angle) * speed + b.px) * dt;
    b.y += (Math.sin(b.angle) * speed + b.py) * dt;
    const slow = Math.exp(-6 * dt);
    b.px *= slow;
    b.py *= slow;
    b.step += speed * dt * 0.16;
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
  shotWait += SHOT_GAP;
  robot.aim = angle;
  robot.kick = 1;
  const c = Math.cos(angle), s = Math.sin(angle);
  shots.push({ x: robot.x + c * 20, y: robot.y + 8 + s * 20, vx: c * SHOT_SPEED, vy: s * SHOT_SPEED, age: 0 });
}

function moveShots(dt) {
  for (const s of shots) {
    const x0 = s.x, y0 = s.y, mx = s.vx * dt, my = s.vy * dt, len2 = mx * mx + my * my || 1;
    s.x += mx;
    s.y += my;
    s.age += dt;
    let hit = null, first = 2;
    for (const b of bugs) {   // check the whole path of this step, so fast shots never skip a bug
      if (b.dead || b.hit > 0) continue;
      const k = clamp(((b.x - x0) * mx + (b.y - y0) * my) / len2, 0, 1);
      const dx = b.x - x0 - mx * k, dy = b.y - y0 - my * k, reach = b.r + 6;
      if (dx * dx + dy * dy < reach * reach && k < first) { first = k; hit = b; }
    }
    if (hit) { hitBug(hit, Math.atan2(s.vy, s.vx)); s.dead = true; }
    else if (s.x < -40 || s.y < -40 || s.x > W + 40 || s.y > H + 40) s.dead = true;
  }
}

function checkTouch() {
  if (safe > 0) return;
  for (const b of bugs) {
    if (b.dead || b.hit > 0 || Math.hypot(b.x - robot.x, b.y - robot.y) > b.r * 0.85 + ROBOT_SIZE * 0.8) continue;
    hearts--;
    showHearts();
    hitBug(b, Math.atan2(b.y - robot.y, b.x - robot.x));
    shake = 1;
    flash = 1;
    blasts.push({ x: robot.x, y: robot.y, r: 24, reached: new Set([b]) });
    if (hearts > 0) {
      safe = SAFE_TIME;
      freeze = 0.1;           // everything stops for a blink, so the hit lands
    } else {
      state = 'dying';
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
      const push = (1 - d / BLAST_REACH) * BLAST_POWER + 260;
      b.px += dx / d * push;
      b.py += dy / d * push;
      b.stun = 0.55;
      b.spin = rand(12, 26) * (Math.random() < 0.5 ? -1 : 1);
    }
  }
  blasts = blasts.filter(w => w.r < BLAST_REACH);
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
    robot.y = clamp(y, edge + 26, H - edge - 9);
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

  robotFeelings(dt);

  moveBlasts(dt);
  moveBugs(dt);
  moveShots(dt);
  if (state === 'playing') checkTouch();

  const drag = Math.exp(-4 * dt);
  for (const p of bits) {
    p.x += p.vx * dt; p.y += p.vy * dt;
    p.vx *= drag; p.vy *= drag;
    p.life -= dt;
  }
  for (const f of flashes) f.life -= dt;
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

let last = performance.now();
function frame(now) {
  const dt = Math.min(Math.max(0, now - last) / 1000, 0.05);
  keepUp(now - last);
  last = now;
  update(dt);
  draw();
  requestAnimationFrame(frame);
}

addEventListener('resize', resize);
resize();

// Draw one of everything behind the robot for a moment while the page opens,
// so the first bug and the first shot don't cause a hiccup.
bugs = BUG_LOOKS.map((_, look) => ({ x: robot.x, y: robot.y, r: 10, speed: 0, angle: 0, ahead: 0, phase: 0, step: 0, px: 0, py: 0, look, hit: look % 2 }));
shots = [{ x: robot.x, y: robot.y, vx: 1, vy: 0, age: 0 }];
splats = [{ x: robot.x, y: robot.y, angle: 0, size: 0.4, look: 0, shape: 0, age: 0 }];
rings = [{ x: robot.x, y: robot.y, r: 8, grow: 1, life: 0.05, max: 0.05, color: GOLD }];
flashes = [{ x: robot.x, y: robot.y, r: 20, life: 0.05, max: 0.05, color: GOLD }];
for (const look of BUG_LOOKS) burst(robot.x, robot.y, look.main, 1, 1);
robot.kick = 1;
draw();
setTimeout(() => {
  if (state !== 'ready') return;
  bugs = []; shots = []; bits = []; splats = []; robot.kick = 0;
}, 60);
requestAnimationFrame(frame);
