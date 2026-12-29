'use strict';

// Everything you see is drawn here with code. game.js holds the rules of the game.
//
// How the night works: the garden is painted once in daylight colors. Each frame a small
// "light map" is built from the moon, the lamp, the bugs and the shots, and the garden is
// multiplied by it. Whatever has no light on it stays dark.

const INK = '#0b1420';
const GOLD = '#ffc95c';
const GEM_COLOR = '#5effc8';
const ZAP_COLOR = '#a48bff';
const LAMP_REACH = 350;       // how far the lamp shines
const SPLAT_TIME = 32;        // seconds a splat stays on the ground
const LIGHT_CELL = 7;         // one light map pixel covers this many game units

const BUG_LOOKS = [
  { main: '#ff4796', light: '#ffc4de', deep: '#9c1259', leg: '#d63c80' },   // ladybird
  { main: '#8cf23c', light: '#f1ffc0', deep: '#2f7d1d', leg: '#6dbb35' },   // firefly
  { main: '#2fdcff', light: '#d3fbff', deep: '#0c6a9c', leg: '#2ba6c9' },   // stag beetle
  { main: '#a86bff', light: '#e6d2ff', deep: '#4d1fa8', leg: '#8a58d6' },   // thorn bug
  { main: '#ff8b2b', light: '#ffe9b0', deep: '#a83408', leg: '#e0701c' },   // fast wasp
  { main: '#ff4a36', light: '#ffd9a0', deep: '#8c1414', leg: '#7486ab' },   // big one with a hard shell
  { main: '#ff2f55', light: '#ffd1a8', deep: '#6e0a2c', leg: '#b3264b' },   // bosses
  { main: '#22e6a0', light: '#e4ffd0', deep: '#07564f', leg: '#1ba57c' },
  { main: '#c04dff', light: '#ffd6f6', deep: '#430f8a', leg: '#8a3cc4' },
];
const SMALL_LOOKS = 4, FAST_LOOK = 4, BIG_LOOK = 5, BOSS_LOOKS = [6, 7, 8];

let ground = null, ambient = null, lightMap = null, light = null, vines = null;
let bugSprites = [], bigSprites = [], flashSprites = [], splatSprites = [], hurtEdge = null, gemSprite = null, sawSprite = null, boltSprite = null, plantSprites = [], plants = [], motes = [];
const TAU = Math.PI * 2;

// ---------- Small helpers ----------
function layer(w, h, k) {     // a hidden canvas measured in game units
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.ceil(w * k));
  c.height = Math.max(1, Math.ceil(h * k));
  const g = c.getContext('2d');
  g.scale(k, k);
  g.lineCap = g.lineJoin = 'round';
  return [c, g];
}

function seeded(seed) {       // the same garden grows every time
  return (a = 0, b = 1) => a + (seed = (seed * 16807) % 2147483647) / 2147483647 * (b - a);
}

const glows = new Map();
function glow(color, core = false) {   // a soft round light, painted once per color
  const key = color + core;
  if (!glows.has(key)) {
    const c = document.createElement('canvas');
    c.width = c.height = 96;
    const g = c.getContext('2d');
    const fade = g.createRadialGradient(48, 48, 0, 48, 48, 48);
    const steps = [[0, 'ff'], [0.15, 'cc'], [0.3, '85'], [0.45, '4c'], [0.6, '25'], [0.8, '0a'], [1, '00']];
    for (const [at, alpha] of steps) fade.addColorStop(at, color + alpha);
    g.fillStyle = fade;
    g.fillRect(0, 0, 96, 96);
    if (core) {
      const hot = g.createRadialGradient(48, 48, 0, 48, 48, 15);
      hot.addColorStop(0, '#ffffff');
      hot.addColorStop(0.5, '#ffffffcc');
      hot.addColorStop(1, '#ffffff00');
      g.fillStyle = hot;
      g.fillRect(0, 0, 96, 96);
    }
    glows.set(key, c);
  }
  return glows.get(key);
}

function stampGlow(g, color, x, y, r, alpha, core) {
  g.globalAlpha = alpha;
  g.drawImage(glow(color, core), x - r, y - r, r * 2, r * 2);
}

function leaf(g, x, y, length, width, angle, fill, vein) {
  g.save();
  g.translate(x, y);
  g.rotate(angle);
  g.beginPath();
  g.moveTo(0, 0);
  g.bezierCurveTo(length * 0.25, -width, length * 0.7, -width * 0.8, length, 0);
  g.bezierCurveTo(length * 0.7, width * 0.8, length * 0.25, width, 0, 0);
  g.fillStyle = fill;
  g.fill();
  if (vein) {
    g.strokeStyle = vein;
    g.lineWidth = Math.max(0.8, length * 0.03);
    g.beginPath();
    g.moveTo(0, 0);
    g.lineTo(length * 0.92, 0);
    if (length > 30) {
      for (let i = 1; i < 5; i++) {
        const at = length * (0.12 + i * 0.15), w = width * (0.4 - Math.abs(i - 2) * 0.09);
        g.moveTo(at, 0); g.lineTo(at + length * 0.13, -w);
        g.moveTo(at, 0); g.lineTo(at + length * 0.13, w);
      }
    }
    g.stroke();
  }
  g.restore();
}

function fern(g, x, y, length, angle, color, vein) {   // a frond that curls toward its tip
  const parts = 17, stride = length / parts, bend = 0.055 * (Math.sin(x + y + angle * 5) > 0 ? 1 : -1);
  let px = x, py = y, a = angle;
  g.strokeStyle = vein;
  g.lineWidth = 1.8;
  for (let i = 0; i < parts; i++) {
    const nx = px + Math.cos(a) * stride, ny = py + Math.sin(a) * stride;
    g.beginPath(); g.moveTo(px, py); g.lineTo(nx, ny); g.stroke();
    const size = length * 0.2 * Math.sin(Math.PI * (0.22 + 0.76 * i / parts));
    if (i > 1) for (const s of [-1, 1]) leaf(g, nx, ny, size, stride * 0.42, a + s * 1.25, color);
    px = nx; py = ny;
    a += bend * (1 + i * 0.12);
  }
}

function roundBox(g, x, y, w, h, r) {
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}

function dot(g, x, y, r, color) {
  g.fillStyle = color;
  g.beginPath(); g.arc(x, y, r, 0, TAU); g.fill();
}

// ---------- Painting everything that only needs painting once ----------
function paintArt() {
  const k = scale * dpr;
  paintGround(k);
  paintLight();
  paintVines(k);
  paintPlants(k);
  bugSprites = BUG_LOOKS.map((look, i) => i < BIG_LOOK ? paintBug(look, i, k) : i > BIG_LOOK ? paintBoss(look, k * 3.6) : null);
  bigSprites = [0, 1, 2].map(stage => paintBig(BUG_LOOKS[BIG_LOOK], stage, k * 2.1));   // whole, cracked, broken
  bugSprites[BIG_LOOK] = bigSprites[0];
  flashSprites = bugSprites.map(paintFlash);
  splatSprites = BUG_LOOKS.map((look, i) => [0, 1, 2].map(shape => paintSplat(look, i * 31 + shape * 97 + 5, k)));
  paintBolt(k);
  paintHurtEdge();
  let g;
  [gemSprite, g] = layer(32, 32, k * 1.3);
  g.translate(16, 16);
  drawGem(g, 12);
  [sawSprite, g] = layer(56, 56, k);
  g.translate(28, 28);
  drawSaw(g, 22);
}

function drawGem(g, s) {
  const shape = (...points) => { g.beginPath(); for (const [x, y] of points) g.lineTo(x * s, y * s); g.closePath(); };
  shape([0, -1.05], [0.78, -0.2], [0, 1.1], [-0.78, -0.2]);
  g.strokeStyle = INK; g.lineWidth = s * 0.36; g.stroke();
  g.fillStyle = '#1fc996'; g.fill();
  shape([0, -1.05], [0.78, -0.2], [0, -0.2]); g.fillStyle = '#8dffdc'; g.fill();
  shape([0, -1.05], [-0.78, -0.2], [0, -0.2]); g.fillStyle = '#d6fff2'; g.fill();
  shape([-0.78, -0.2], [0, -0.2], [0, 1.1]); g.fillStyle = '#4bf0ba'; g.fill();
}

function drawSaw(g, s) {
  g.beginPath();
  for (let i = 0; i < 12; i++) {
    const a = i / 12 * TAU;
    g.lineTo(Math.cos(a) * s * 0.76, Math.sin(a) * s * 0.76);
    g.lineTo(Math.cos(a + 0.42) * s * 1.05, Math.sin(a + 0.42) * s * 1.05);
  }
  g.closePath();
  const steel = g.createLinearGradient(-s, -s, s, s);
  steel.addColorStop(0, '#ffffff'); steel.addColorStop(0.5, '#a9c4dc'); steel.addColorStop(1, '#5f7da0');
  g.fillStyle = steel; g.strokeStyle = INK; g.lineWidth = s * 0.13;
  g.stroke(); g.fill();
  g.strokeStyle = '#46627f'; g.lineWidth = s * 0.07;
  g.beginPath(); g.arc(0, 0, s * 0.58, 0.2, 2.2); g.stroke();
  g.beginPath(); g.arc(0, 0, s * 0.58, 3.4, 5.4); g.stroke();
  dot(g, 0, 0, s * 0.33, INK);
  dot(g, 0, 0, s * 0.24, '#f0964a');
}

// The pictures on the upgrade cards.
function paintIcon(id) {
  const [c, g] = layer(72, 72, 3), tint = UPGRADES[id].tint;
  c.className = 'icon';
  g.translate(36, 36);
  stampGlow(g, tint, 0, 0, 36, 0.55);
  g.globalAlpha = 1;
  const bolt = (x, y, angle, size) => {
    g.save();
    g.translate(x, y);
    g.rotate(angle);
    g.scale(size, size);
    g.fillStyle = '#ffb02e'; g.beginPath(); g.moveTo(-30, 0); g.lineTo(8, -5.5); g.arc(8, 0, 5.5, -Math.PI / 2, Math.PI / 2); g.fill();
    g.fillStyle = '#fff8dc'; g.beginPath(); g.moveTo(-20, 0); g.lineTo(8, -2.8); g.arc(8, 0, 2.8, -Math.PI / 2, Math.PI / 2); g.fill();
    g.restore();
  };
  g.strokeStyle = INK;
  g.lineWidth = 3;
  if (id === 'rapid') { bolt(17, -13, 0, 0.95); bolt(6, 0, 0, 0.95); bolt(17, 13, 0, 0.95); }
  if (id === 'multi') for (const a of [-0.55, 0, 0.55]) bolt(-22 + Math.cos(a) * 36, Math.sin(a) * 36, a, 0.95);
  if (id === 'saws') { drawSaw(g, 21); }
  if (id === 'zap') {
    g.beginPath();
    for (const [x, y] of [[6, -27], [-15, 4], [-2, 4], [-7, 27], [15, -6], [2, -6]]) g.lineTo(x, y);
    g.closePath(); g.lineWidth = 6; g.stroke(); g.fillStyle = '#efe8ff'; g.fill();
    g.strokeStyle = tint; g.lineWidth = 2; g.stroke();
  }
  if (id === 'pierce') {
    for (const x of [-9, 9]) { g.strokeStyle = tint; g.lineWidth = 4; g.beginPath(); g.ellipse(x, 0, 7, 19, 0, 0, TAU); g.stroke(); }
    bolt(15, 0, 0, 1.15);
  }
  if (id === 'magnet') {
    const bow = () => { g.beginPath(); g.moveTo(-13, -18); g.lineTo(-13, 3); g.arc(0, 3, 13, Math.PI, 0, true); g.lineTo(13, -18); g.stroke(); };
    g.lineCap = 'butt';
    g.lineWidth = 15; bow();
    g.strokeStyle = '#ff5470'; g.lineWidth = 9.5; bow();
    g.strokeStyle = '#f3f6ff';
    for (const x of [-13, 13]) { g.beginPath(); g.moveTo(x, -17); g.lineTo(x, -9); g.stroke(); }
    g.translate(0, -15); drawGem(g, 8.5);
  }
  if (id === 'speed') {
    g.fillStyle = '#f0964a';
    g.beginPath(); g.moveTo(-6, -19); g.lineTo(9, -19); g.lineTo(9, 0); g.quadraticCurveTo(26, 2, 25, 14); g.lineTo(-7, 14); g.closePath(); g.fill(); g.stroke();
    roundBox(g, -9, 12, 36, 7, 3); g.fillStyle = '#fff3d6'; g.fill(); g.stroke();
    g.strokeStyle = tint; g.lineWidth = 3.5;
    g.beginPath(); g.moveTo(-14, -12); g.lineTo(-24, -12); g.moveTo(-14, 0); g.lineTo(-30, 0); g.moveTo(-16, 12); g.lineTo(-25, 12); g.stroke();
  }
  if (id === 'heart') {
    g.beginPath(); g.moveTo(0, 22);
    g.bezierCurveTo(-34, -2, -22, -25, 0, -11);
    g.bezierCurveTo(22, -25, 34, -2, 0, 22);
    g.fillStyle = '#ff4d74'; g.fill(); g.stroke();
    g.strokeStyle = '#ffffff'; g.lineWidth = 5;
    g.beginPath(); g.moveTo(0, -5); g.lineTo(0, 11); g.moveTo(-8, 3); g.lineTo(8, 3); g.stroke();
  }
  return c;
}

function paintGround(k) {
  let g;
  [ground, g] = layer(W, H, k);
  const r = seeded(11), area = W * H;
  g.fillStyle = '#56753f';
  g.fillRect(0, 0, W, H);

  for (let i = 0; i < area / 9000; i++) {              // moss and bare soil
    const color = ['#6b8a46', '#4a6a3b', '#6a6a42', '#5d8450'][i % 4];
    stampGlow(g, color, r(0, W), r(0, H), r(50, 130), 0.75);
  }
  g.globalAlpha = 1;

  const greens = ['#5f8a45', '#4b7440', '#73984c', '#4f8256', '#658f3f'];
  for (let i = 0; i < area / 620; i++) {               // a carpet of small leaves
    leaf(g, r(0, W), r(0, H), r(9, 19), r(3, 6), r(0, TAU), greens[Math.floor(r(0, 5))], '#42633766');
  }

  // A stepping stone path winds through the garden.
  const long = Math.max(W, H), wide = Math.min(W, H), across = W >= H;
  for (let d = 20, n = 0; d < long + 40; d += r(76, 94), n++) {
    const side = wide * (0.5 + 0.24 * Math.sin(d / long * 5.4 + 0.5)) + (n % 2 ? 13 : -13);
    const x = across ? d : side, y = across ? side : d;
    const a = r(28, 36), b = r(22, 28), turn = r(-0.5, 0.5), bumps = r(0, 6);
    const stone = (ox, oy, s, color) => {
      g.fillStyle = color;
      g.beginPath();
      for (let i = 0; i <= 26; i++) {
        const t = i / 26 * TAU, m = s * (1 + 0.05 * Math.sin(t * 3 + bumps) + 0.03 * Math.sin(t * 5 + bumps * 2));
        const sx = Math.cos(t) * a * m, sy = Math.sin(t) * b * m;
        g.lineTo(x + ox + sx * Math.cos(turn) - sy * Math.sin(turn), y + oy + sx * Math.sin(turn) + sy * Math.cos(turn));
      }
      g.fill();
    };
    stone(2, 6, 1.06, '#33472f');
    stone(0, 0, 1, '#8b9484');
    stone(-1, -2, 0.9, '#a3ab99');
    for (let i = 0; i < 7; i++) dot(g, x + r(-18, 18), y + r(-13, 13), r(0.8, 2.2), '#8a9382');
    for (let i = 0; i < 6; i++) {                      // moss creeping over the rim
      const t = r(0, TAU);
      leaf(g, x + Math.cos(t) * a, y + Math.sin(t) * b, r(10, 17), r(3, 5), t + Math.PI + r(-0.9, 0.9), greens[i % 5], '#42633766');
    }
  }

  const spot = margin => {                             // more plants near the walls than in the middle
    const x = r(0, W), y = r(0, H);
    const wall = Math.min(x, y, W - x, H - y);
    return wall < margin || r() < 0.22 ? [x, y] : null;
  };
  for (let i = 0; i < area / 9000; i++) {              // big leafy plants and ferns
    const at = spot(95);
    if (!at) continue;
    const [x, y] = at, size = r(30, 62), turn = r(0, TAU);
    stampGlow(g, '#1c3022', x + 3, y + 8, size * 1.35, 0.7);
    g.globalAlpha = 1;
    if (i % 3) {
      const tone = i % 2 ? ['#3f7a4c', '#549460', '#9ccf86'] : ['#4f7f38', '#6da048', '#b9d977'];
      for (let ring = 0; ring < 2; ring++) {
        const count = 7 - ring * 2, len = size * (1 - ring * 0.35);
        for (let n = 0; n < count; n++) {
          leaf(g, x, y, len * r(0.88, 1.1), len * 0.36, turn + ring * 0.5 + n / count * TAU, tone[ring], tone[2] + '90');
        }
      }
    } else {
      for (let n = 0; n < 8; n++) fern(g, x, y, size * r(0.95, 1.35), turn + n / 8 * TAU + r(-0.15, 0.15), n % 2 ? '#5b9a55' : '#4a8550', '#3b6a3e');
    }
  }

  for (let i = 0; i < area / 21000; i++) {             // flowers in little groups
    const cx = r(0, W), cy = r(0, H);
    const petal = ['#f4f0ff', '#ffb3cf', '#a9b8ff', '#ffe3a3'][i % 4];
    for (let n = 0; n < 4; n++) {
      const x = cx + r(-26, 26), y = cy + r(-20, 20), size = r(4, 6.5), turn = r(0, TAU);
      dot(g, x + 1, y + 4, size * 1.3, '#25392a99');
      for (let p = 0; p < 5; p++) leaf(g, x, y, size * 1.7, size * 0.75, turn + p / 5 * TAU, petal);
      dot(g, x, y, size * 0.42, '#f2a93b');
    }
  }

  for (let i = 0; i < area / 48000; i++) {             // toadstools
    const cx = r(30, W - 30), cy = r(30, H - 30);
    for (let n = 0; n < 3; n++) {
      const x = cx + (n - 1) * 15 + r(-3, 3), y = cy + (n === 1 ? -5 : 4), s = n === 1 ? 11 : r(6, 8.5);
      g.fillStyle = '#22352a99';
      g.beginPath(); g.ellipse(x + 2, y + s * 0.95, s * 1.1, s * 0.45, 0, 0, TAU); g.fill();
      roundBox(g, x - s * 0.3, y - s * 0.2, s * 0.6, s * 1.2, s * 0.25);
      g.fillStyle = '#efe3c8'; g.fill();
      g.fillStyle = '#d9533f';
      g.beginPath(); g.ellipse(x, y, s, s * 0.78, 0, Math.PI, 0); g.quadraticCurveTo(x, y + s * 0.42, x - s, y); g.fill();
      dot(g, x - s * 0.4, y - s * 0.3, s * 0.17, '#fff0dc');
      dot(g, x + s * 0.15, y - s * 0.5, s * 0.15, '#fff0dc');
      dot(g, x + s * 0.5, y - s * 0.15, s * 0.14, '#fff0dc');
    }
  }
}

function paintLight() {       // moonlight falling through the branches
  let g;
  [ambient, g] = layer(W, H, 1 / LIGHT_CELL);
  const r = seeded(29);
  g.fillStyle = '#34487c';
  g.fillRect(0, 0, W + LIGHT_CELL, H + LIGHT_CELL);
  for (let i = 0; i < W * H / 42000; i++) stampGlow(g, '#7f9fe0', r(0, W), r(0, H), r(60, 150), 0.42);
  for (let i = 0; i < W * H / 60000; i++) stampGlow(g, '#141d3c', r(0, W), r(0, H), r(90, 180), 0.8);
  g.globalAlpha = 1;
  const edge = g.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.3, W / 2, H / 2, Math.hypot(W, H) * 0.56);
  edge.addColorStop(0, '#0a102400');
  edge.addColorStop(1, '#0a1024b0');
  g.fillStyle = edge;
  g.fillRect(0, 0, W + LIGHT_CELL, H + LIGHT_CELL);
  [lightMap, light] = layer(W, H, 1 / LIGHT_CELL);
}

function paintVines(k) {      // dark leaves hanging over the four walls, which the bugs crawl out from under
  const r = seeded(53), deep = 46;
  const strip = length => {
    const [c, g] = layer(length, deep, k);
    for (let x = -10; x < length + 10; x += r(9, 17)) {
      const size = r(17, 40) * (0.75 + 0.25 * Math.sin(x * 0.021));
      leaf(g, x, -5, size, size * 0.3, Math.PI / 2 + r(-0.6, 0.6), r() < 0.5 ? '#0c1f27' : '#0f2a2e', '#2c5a5f80');
    }
    return c;
  };
  vines = { top: strip(W), bottom: strip(W), left: strip(H), right: strip(H), deep };
}

function paintPlants(k) {     // taller plants that sway and lean away from the robot
  const r = seeded(71);
  plantSprites = [0, 1, 2].map(kind => {
    const [c, g] = layer(60, 60, k);
    g.translate(30, 57);
    for (let i = 0; i < (kind === 0 ? 13 : 8); i++) {
      const lean = r(-1, 1), tall = r(26, 48) * (1 - Math.abs(lean) * 0.3);
      const tipX = lean * 23, tipY = -tall;
      g.strokeStyle = ['#6ea04e', '#8bbb5a', '#558a4c'][i % 3];
      g.lineWidth = kind === 0 ? 2.6 : 1.8;
      g.beginPath(); g.moveTo(lean * 4, 0); g.quadraticCurveTo(lean * 5, -tall * 0.6, tipX, tipY); g.stroke();
      if (kind === 1 && i % 2) for (let n = 0; n < 4; n++) dot(g, tipX * (1 - n * 0.09), tipY + n * 5, 2.9 - n * 0.2, n % 2 ? '#c3a5ff' : '#a685f0');
      if (kind === 2) leaf(g, tipX * 0.9, tipY + 6, 12, 3, -Math.PI / 2 + lean, '#d8d49a');
    }
    return c;
  });
  plants = [];
  for (let i = 0; i < W * H / 19000; i++) {
    plants.push({ x: r(10, W - 10), y: r(30, H), kind: i % 3, size: r(0.7, 1.15), phase: r(0, 7), lean: 0 });
  }
  plants.sort((a, b) => a.y - b.y);
  motes = Array.from({ length: 34 }, () => ({ a: r(0, TAU), d: r(30, 230), s: r(0.1, 0.35), r: r(2.5, 5), p: r(0, 7) }));
}

const BUG_BOX = 84, BUG_R = 20;

function cracks(g, lines, color, width) {
  g.strokeStyle = color;
  g.lineWidth = width;
  g.beginPath();
  for (const line of lines) line.forEach(([x, y], i) => i ? g.lineTo(x, y) : g.moveTo(x, y));
  g.stroke();
}

function paintBig(look, stage, k) {   // rhino beetle in stone armor, with something hot inside
  const [c, g] = layer(BUG_BOX, BUG_BOX, k);
  g.translate(BUG_BOX / 2, BUG_BOX / 2);
  const hot = g.createRadialGradient(-4, 0, 1, -4, 0, 24);
  hot.addColorStop(0, '#fff3c0'); hot.addColorStop(0.4, '#ff9a3c'); hot.addColorStop(1, look.deep);
  g.strokeStyle = INK;
  g.fillStyle = stage === 2 ? look.main : '#7387b0';                       // horn
  g.beginPath(); g.moveTo(20, -6); g.quadraticCurveTo(29, -4, 37, -11); g.quadraticCurveTo(36, 1, 21, 6); g.closePath();
  g.lineWidth = 3; g.stroke(); g.fill();
  dot(g, 16, 0, 11.5, INK); dot(g, 16, 0, 10, stage === 2 ? '#5a1420' : '#33415f');
  g.beginPath(); g.ellipse(-4, 0, 21.5, 19, 0, 0, TAU);
  g.lineWidth = 3; g.stroke(); g.fillStyle = hot; g.fill();
  if (stage === 2) {
    cracks(g, [[[-24, 0], [14, 0]], [[-14, -15], [-11, 0], [-14, 15]], [[-3, -18], [0, 0], [-3, 18]], [[8, -13], [10, 0], [8, 13]]], '#7a1512', 2);
    g.strokeStyle = look.light; g.lineWidth = 1.4; g.beginPath(); g.ellipse(-4, 0, 20.5, 18, 0, 0, TAU); g.stroke();
  } else {
    for (const s of [-1, 1]) {                                             // two armor plates with a glowing seam
      const steel = g.createLinearGradient(0, s * 2, 0, s * 20);
      steel.addColorStop(0, s < 0 ? '#aabbdc' : '#6a7da6'); steel.addColorStop(1, s < 0 ? '#5d709a' : '#2f3c5c');
      g.beginPath(); g.moveTo(16, s * 1.6); g.lineTo(-25, s * 1.6); g.quadraticCurveTo(-24, s * 20, -4, s * 20); g.quadraticCurveTo(13, s * 19, 16, s * 1.6);
      g.closePath(); g.fillStyle = steel; g.fill();
      g.strokeStyle = '#d5e2ff'; g.lineWidth = 1.1; g.stroke();
      for (const [x, y] of [[-15, 9], [-3, 13], [7, 8]]) { dot(g, x, s * y, 2.3, '#26314d'); dot(g, x - 0.5, s * y - 0.6, 1.5, '#c6d5f5'); }
    }
    if (stage === 1) {
      const lines = [[[-20, -10], [-12, -6], [-9, -13], [-2, -7], [4, -14]], [[-9, -6], [-4, -2]], [[-18, 6], [-10, 11], [-5, 5], [3, 12], [9, 6]], [[-10, 11], [-12, 17]], [[3, 12], [1, 18]]];
      cracks(g, lines, INK, 4.4); cracks(g, lines, '#ff7a2e', 2.8); cracks(g, lines, '#ffe9a8', 1.1);
    }
  }
  for (const s of [-1, 1]) { dot(g, 20, s * 5, 3.6, '#ffe9a8'); dot(g, 21.2, s * 4.6, 1.7, INK); }
  return c;
}

function paintBoss(look, k) {
  const [c, g] = layer(BUG_BOX, BUG_BOX, k);
  g.translate(BUG_BOX / 2 - 2, BUG_BOX / 2);
  const shell = g.createRadialGradient(-10, -6, 2, -8, 0, 27);
  shell.addColorStop(0, look.main); shell.addColorStop(0.55, look.deep); shell.addColorStop(1, '#190a1e');
  const edge = (width = 1.6) => { g.strokeStyle = INK; g.lineWidth = width; g.stroke(); };

  for (const s of [-1, 1]) {                           // thorns along both sides
    for (let i = 0; i < 6; i++) {
      const at = 0.75 + i * 0.36, x = -8 + Math.cos(at) * 23, y = s * Math.sin(at) * 19;
      g.beginPath(); g.moveTo(x + 3.6, y - s); g.lineTo(x + Math.cos(at) * 8 - 2, y + s * Math.sin(at) * 8.5); g.lineTo(x - 3.6, y - s);
      g.closePath(); g.fillStyle = look.light; edge(2); g.fill();
    }
    g.beginPath();                                     // great jaws
    g.moveTo(20, s * 4); g.bezierCurveTo(27, s * 19, 39, s * 15, 41, s * 2.5); g.bezierCurveTo(36, s * 9, 30, s * 8, 25, s * 1.5);
    g.closePath(); g.fillStyle = '#ffdf9f'; edge(2.2); g.fill();
    g.beginPath(); g.moveTo(31, s * 11.6); g.lineTo(30, s * 6); g.lineTo(34, s * 9.6); g.closePath(); g.fill();
  }

  g.beginPath(); g.ellipse(-9, 0, 25, 21, 0, 0, TAU); edge(2.6); g.fillStyle = shell; g.fill();
  g.save(); g.clip();                                  // glowing seams between the plates
  const seams = [[[-36, 0], [16, 0]]];
  for (const x of [-25, -15, -5, 5]) for (const s of [-1, 1]) seams.push([[x + 3, 0], [x, s * 8], [x - 4, s * 15], [x - 11, s * 23]]);
  cracks(g, seams, look.deep, 3.4); cracks(g, seams, look.main, 1.8); cracks(g, seams, look.light, 0.7);
  for (const s of [-1, 1]) for (const [x, y, r] of [[-20, 9, 2.2], [-10, 9.5, 2.8], [0, 9, 2.4]]) { dot(g, x, s * y, r + 0.9, INK); dot(g, x, s * y, r, look.main); dot(g, x - 0.4, s * y - 0.5, r * 0.45, '#ffffff'); }
  g.fillStyle = '#ffffff30'; g.beginPath(); g.ellipse(-10, -15, 14, 3, -0.08, 0, TAU); g.fill();
  g.restore();
  g.beginPath(); g.ellipse(-9, 0, 24.3, 20.3, 0, 0, TAU); g.strokeStyle = look.main; g.lineWidth = 1; g.stroke();

  g.beginPath(); g.ellipse(12, 0, 9.5, 15, 0, 0, TAU); edge(2.4);          // neck plate
  const neck = g.createLinearGradient(4, 0, 22, 0);
  neck.addColorStop(0, '#2a1030'); neck.addColorStop(1, look.deep);
  g.fillStyle = neck; g.fill(); g.strokeStyle = look.main; g.lineWidth = 0.9; g.stroke();
  for (const y of [-9.5, 0, 9.5]) {                    // a crown of horns
    g.beginPath(); g.moveTo(9, y - 3); g.lineTo(18 - Math.abs(y) * 0.3, y * 1.12); g.lineTo(9, y + 3); g.closePath();
    g.fillStyle = '#ffdf9f'; edge(1.4); g.fill();
  }
  g.beginPath(); g.ellipse(21, 0, 7.5, 9.5, 0, 0, TAU); edge(2.2); g.fillStyle = '#241030'; g.fill();
  for (const s of [-1, 1]) {
    for (const [x, y, r] of [[23.5, 4.4, 3], [18.8, 7, 1.7], [27, 1.6, 1.3]]) { dot(g, x, s * y, r + 0.7, look.main); dot(g, x, s * y, r, '#fff6d8'); }
    dot(g, 24.4, s * 4, 1.3, INK);
    g.strokeStyle = INK; g.lineWidth = 1.7;            // angry brows
    g.beginPath(); g.moveTo(21, s * 8); g.lineTo(27, s * 4.6 + s * 1.6); g.stroke();
  }
  return c;
}

function paintBug(look, kind, k) {
  const [c, g] = layer(BUG_BOX, BUG_BOX, k * 1.2);
  g.translate(BUG_BOX / 2, BUG_BOX / 2);
  const shine = g.createRadialGradient(-3, -4, 1, -3, 0, 25);
  shine.addColorStop(0, look.light);
  shine.addColorStop(0.35, look.main);
  shine.addColorStop(1, look.deep);
  const outline = () => { g.strokeStyle = INK; g.lineWidth = 2.4; g.stroke(); };
  const rim = () => { g.strokeStyle = look.light; g.lineWidth = 1.5; g.stroke(); };

  g.strokeStyle = look.main;                           // feelers
  g.lineWidth = 2;
  g.beginPath();
  g.moveTo(20, -4); g.quadraticCurveTo(28, -6, 31, -13);
  g.moveTo(20, 4); g.quadraticCurveTo(28, 6, 31, 13);
  g.stroke();
  dot(g, 31, -13, 2.6, look.light);
  dot(g, 31, 13, 2.6, look.light);

  if (kind === 2) {                                    // stag beetle pincers
    g.fillStyle = look.main;
    for (const s of [-1, 1]) {
      g.beginPath();
      g.moveTo(19, s * 3); g.quadraticCurveTo(30, s * 16, 38, s * 3); g.quadraticCurveTo(31, s * 9, 24, s * 1);
      g.fill(); outline();
    }
  }
  dot(g, 16, 0, 10.5, '#1b1838'); g.strokeStyle = look.main; g.lineWidth = 1.6; g.stroke();   // head

  g.fillStyle = shine;
  if (kind === 0) {                                    // ladybird: round with dark spots
    g.beginPath(); g.ellipse(-4, 0, 20, 17.5, 0, 0, TAU); outline(); g.fill(); rim();
    for (const [x, y, s] of [[3, -9, 3.6], [3, 9, 3.6], [-9, -8, 4], [-9, 8, 4], [-17, -3.5, 2], [-17, 3.5, 2]]) dot(g, x, y, s, '#3d0a2b');
    g.strokeStyle = '#3d0a2b'; g.lineWidth = 2.2;
    g.beginPath(); g.moveTo(-23, 0); g.lineTo(15, 0); g.stroke();
  } else if (kind === 1) {                             // firefly: dark wings, a blazing tail
    g.beginPath(); g.ellipse(-9, 0, 20, 12.5, 0, 0, TAU); outline(); g.fill(); rim();
    const tail = g.createRadialGradient(-20, 0, 0, -20, 0, 15);
    tail.addColorStop(0, '#ffffff'); tail.addColorStop(0.5, '#eaffa0'); tail.addColorStop(1, '#b8ff5a00');
    g.fillStyle = tail; g.beginPath(); g.ellipse(-16, 0, 13, 10.5, 0, 0, TAU); g.fill();
    for (const s of [-1, 1]) {
      g.save(); g.translate(10, s * 3); g.rotate(s * -0.2);
      g.beginPath(); g.ellipse(-12, s * 3.5, 15, 6.5, 0, 0, TAU);
      g.fillStyle = '#1c4a26'; g.fill(); g.strokeStyle = look.main; g.lineWidth = 1.6; g.stroke();
      g.restore();
    }
  } else if (kind === 2) {                             // stag beetle: long striped shell
    g.beginPath(); g.ellipse(-5, 0, 21, 15.5, 0, 0, TAU); outline(); g.fill(); rim();
    g.strokeStyle = '#063a5c'; g.lineWidth = 2.6;
    g.beginPath();
    for (const s of [-1, 1]) for (const y of [5, 10]) { g.moveTo(10 - y * 0.5, s * y); g.quadraticCurveTo(-8, s * (y + 1.5), -21 + y * 0.6, s * y * 0.7); }
    g.moveTo(-25, 0); g.lineTo(15, 0);
    g.stroke();
  } else if (kind === 4) {                             // wasp: a dart with blurred wings
    for (const s of [-1, 1]) {
      g.save(); g.translate(4, s * 5); g.rotate(s * -0.62 + Math.PI);
      g.beginPath(); g.ellipse(14, 0, 17, 6, 0, 0, TAU);
      g.fillStyle = '#fff1cf66'; g.fill(); g.strokeStyle = '#fff1cfaa'; g.lineWidth = 1.2; g.stroke();
      g.restore();
    }
    g.fillStyle = shine;
    g.beginPath(); g.moveTo(14, -7); g.quadraticCurveTo(-8, -14, -34, 0); g.quadraticCurveTo(-8, 14, 14, 7); g.closePath();
    outline(); g.fill();
    g.save(); g.clip(); g.strokeStyle = '#3b1206'; g.lineWidth = 4;
    for (const x of [-20, -10, 1]) { g.beginPath(); g.moveTo(x, -14); g.quadraticCurveTo(x + 4, 0, x, 14); g.stroke(); }
    g.restore();
    rim();
  } else {                                             // thorn bug: a spiky shield
    g.beginPath();
    for (let i = 0; i < 18; i++) {
      const a = i / 18 * TAU + TAU / 36, d = i % 2 ? 24 : 16.5;
      g.lineTo(-4 + Math.cos(a) * d, Math.sin(a) * d * 0.9);
    }
    g.closePath(); outline(); g.fill(); rim();
    g.strokeStyle = '#2c0f66'; g.lineWidth = 2.4;
    for (const d of [6, 11.5]) { g.beginPath(); g.arc(-4, 0, d, 0, TAU); g.stroke(); }
    dot(g, -4, 0, 3, '#ffffff');
  }
  g.fillStyle = '#ffffff55';                           // a wet highlight
  if (kind !== 1 && kind !== 4) { g.beginPath(); g.ellipse(-4, -10, 9, 2.6, -0.1, 0, TAU); g.fill(); }
  for (const s of [-1, 1]) { dot(g, 20, s * 5, 4, '#ffffff'); dot(g, 21.4, s * 4.6, 1.9, INK); }   // eyes
  return c;
}

function paintFlash(bug) {    // the same bug in white hot
  const c = document.createElement('canvas');
  c.width = bug.width;
  c.height = bug.height;
  const g = c.getContext('2d');
  g.drawImage(bug, 0, 0);
  g.globalCompositeOperation = 'source-atop';
  g.fillStyle = 'rgba(255,255,255,0.93)';
  g.fillRect(0, 0, c.width, c.height);
  return c;
}

const SPLAT_BOX = 120;
function paintSplat(look, seed, k) {   // goo thrown forward, toward the right
  const [c, g] = layer(SPLAT_BOX, SPLAT_BOX, k);
  const r = seeded(seed * 7919 + 13);
  g.translate(SPLAT_BOX / 2 - 8, SPLAT_BOX / 2);
  const arms = Array.from({ length: 11 }, (_, i) => {
    const a = i / 11 * TAU + r(-0.2, 0.2), ahead = Math.max(0, Math.cos(a));
    return { a, d: r(17, 25) + ahead * ahead * r(8, 26), w: r(2.6, 4.6) };
  });
  const drops = Array.from({ length: 10 }, () => {
    const a = r(-1.1, 1.1) * r(0.4, 1.4), d = r(34, 58);
    return { x: Math.cos(a) * d, y: Math.sin(a) * d, s: r(1.4, 3.6) };
  });
  const goo = (color, s, grow) => {
    g.fillStyle = g.strokeStyle = color;
    g.beginPath(); g.ellipse(2, 0, 16 * s, 13.5 * s, 0, 0, TAU); g.fill();
    for (const arm of arms) {
      const x = Math.cos(arm.a) * arm.d * s, y = Math.sin(arm.a) * arm.d * s * 0.85;
      g.lineWidth = arm.w * 1.5 * s;
      g.beginPath(); g.moveTo(0, 0); g.lineTo(x, y); g.stroke();
      dot(g, x, y, arm.w * s + grow, color);
    }
    for (const p of drops) dot(g, p.x, p.y, p.s * s + grow, color);
  };
  goo(look.deep, 1, 1);
  goo(look.main, 0.84, 0);
  g.fillStyle = look.light;
  g.globalAlpha = 0.75;
  g.beginPath(); g.ellipse(-3, -5, 6, 2.6, -0.4, 0, TAU); g.fill();
  dot(g, 8, -4, 1.8, look.light);
  return c;
}

function paintHurtEdge() {    // red closing in from the sides of the screen
  hurtEdge = document.createElement('canvas');
  hurtEdge.width = hurtEdge.height = 128;
  const g = hurtEdge.getContext('2d');
  const fade = g.createRadialGradient(64, 64, 22, 64, 64, 90);
  fade.addColorStop(0, '#ff224a18');
  fade.addColorStop(0.45, '#ff224a50');
  fade.addColorStop(1, '#ff1f45e0');
  g.fillStyle = fade;
  g.fillRect(0, 0, 128, 128);
}

const BOLT_LONG = 92, BOLT_WIDE = 34;
function paintBolt(k) {
  let g;
  [boltSprite, g] = layer(BOLT_LONG, BOLT_WIDE, k);
  const mid = BOLT_WIDE / 2, head = BOLT_LONG - 20;
  const streak = (half, back, color) => {
    const fade = g.createLinearGradient(back, 0, head, 0);
    fade.addColorStop(0, color + '00');
    fade.addColorStop(1, color);
    g.fillStyle = fade;
    g.beginPath();
    g.moveTo(back, mid);
    g.lineTo(head, mid - half);
    g.arc(head, mid, half, -Math.PI / 2, Math.PI / 2);
    g.closePath();
    g.fill();
  };
  stampGlow(g, '#ffb02e', head, mid, 17, 1);
  g.globalAlpha = 0.28; streak(10, 6, '#ff9d1e');
  g.globalAlpha = 0.75; streak(6, 0, '#ffc23d');
  g.globalAlpha = 1; streak(3.4, 14, '#ffffff');
}

// ---------- Painting one frame ----------
function drawLight() {
  const g = light;
  g.globalCompositeOperation = 'copy';
  g.globalAlpha = 1;
  g.drawImage(ambient, 0, 0, ambient.width * LIGHT_CELL, ambient.height * LIGHT_CELL);
  g.globalCompositeOperation = 'lighter';
  const [lx, ly] = lampSpot();
  if (robot.lamp > 0.01) {
    const flicker = 1 + (calm.matches ? 0 : 0.012 * Math.sin(tick * 11) + 0.01 * Math.sin(tick * 17.3));
    stampGlow(g, '#ffd9a0', lx, ly, LAMP_REACH * flicker, Math.min(1, robot.lamp));
    stampGlow(g, '#ffc583', lx, ly, LAMP_REACH * 0.75 * flicker, 0.8 * Math.min(1, robot.lamp));
  }
  for (const b of bugs) stampGlow(g, BUG_LOOKS[b.look].main, b.x, b.y, b.kind === 'boss' ? b.r * 3.4 : Math.min(b.r * 4.6, 120), 0.6);
  for (const s of shots) stampGlow(g, GOLD, s.x, s.y, 105, 0.75);
  for (const s of splats) if (s.age < 2) stampGlow(g, BUG_LOOKS[s.look].main, s.x, s.y, 85, 0.45 * (1 - s.age / 2));
  for (const m of gems) stampGlow(g, GEM_COLOR, m.x, m.y, 48, 0.4);
  if (has.saws && robot.lamp > 0.1) for (const saw of sawSpots()) stampGlow(g, '#cfe4ff', saw.x, saw.y, 62, 0.45);
  for (const w of blasts) stampGlow(g, '#b9fff0', w.x, w.y, w.r * 1.5, 1 - 0.6 * w.r / w.reach);
  for (const f of flashes) stampGlow(g, f.color, f.x, f.y, f.r, Math.min(1, f.life / f.max));
  g.globalAlpha = 1;
}

function lampSpot() {
  return [robot.x - robot.side * 22, robot.y + 6];
}

function drawSplat(s, alpha) {
  const pop = s.age < 0.16 ? 0.45 + 0.7 * Math.sin(s.age / 0.16 * 2.0) : 1.08 - 0.08 * Math.min(1, (s.age - 0.16) * 8);
  const box = SPLAT_BOX * s.size * pop;
  ctx.save();
  ctx.translate(s.x, s.y);
  ctx.rotate(s.angle);
  ctx.globalAlpha = alpha;
  ctx.drawImage(splatSprites[s.look][s.shape], -box / 2, -box / 2, box, box);
  ctx.restore();
}

function drawSplats() {       // stains on the ground, lit by the lamp like everything else
  for (const s of splats) drawSplat(s, (0.5 + 0.35 * Math.max(0, 1 - s.age / 3)) * Math.min(1, (SPLAT_TIME - s.age) / 6));
}

function drawWetSplats() {    // fresh ones still glow in the dark
  ctx.globalCompositeOperation = 'lighter';
  for (const s of splats) if (s.age < 2) drawSplat(s, 0.75 * (1 - s.age / 2));
  ctx.globalCompositeOperation = 'source-over';
}

function drawGems() {
  ctx.globalCompositeOperation = 'lighter';
  for (const m of gems) stampGlow(ctx, GEM_COLOR, m.x, m.y, 25 + 3 * Math.sin(tick * 5 + m.x), 0.6);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  for (const m of gems) {
    const s = 25 * Math.min(1, 0.3 + m.age * 5);
    const turn = 0.72 + 0.28 * Math.sin(tick * 3 + m.x);      // turning in the air
    ctx.drawImage(gemSprite, m.x - s * turn / 2, m.y - s / 2 + Math.sin(tick * 4 + m.x) * 2, s * turn, s);
  }
}

function drawSaws() {
  if (!has.saws || state === 'dying' || state === 'over') return;
  const spots = sawSpots();
  ctx.fillStyle = 'rgba(3,8,16,0.4)';
  for (const s of spots) { ctx.beginPath(); ctx.ellipse(s.x, s.y + 12, 17, 9, 0, 0, TAU); ctx.fill(); }
  ctx.globalCompositeOperation = 'lighter';
  ctx.strokeStyle = '#a9d4ff';
  ctx.lineCap = 'butt';
  for (const s of spots) {                             // a trail behind each blade
    for (let i = 0; i < 10; i++) {
      ctx.globalAlpha = 0.2 - i * 0.019;
      ctx.lineWidth = 26 - i * 2.2;
      ctx.beginPath(); ctx.arc(robot.x, robot.y, SAW_ORBIT, s.a - 0.075 * (i + 1), s.a - 0.075 * i); ctx.stroke();
    }
  }
  ctx.lineCap = 'round';
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  for (const s of spots) {
    ctx.save();
    ctx.translate(s.x, s.y);
    ctx.rotate(tick * 17);
    ctx.drawImage(sawSprite, -28, -28, 56, 56);
    ctx.restore();
  }
}

function drawLightning() {
  if (!arcs.length) return;
  const path = () => {
    ctx.beginPath();
    for (const a of arcs) {
      const dx = a.x1 - a.x0, dy = a.y1 - a.y0, d = Math.hypot(dx, dy) || 1, steps = Math.max(3, Math.round(d / 20));
      const wild = 13 * (0.4 + a.life / a.max);
      ctx.moveTo(a.x0, a.y0);
      for (let i = 1; i < steps; i++) {
        const p = i / steps, j = (i % 2 ? 1 : -1) * Math.sin(i * i * 4.7 + a.x0 * 0.37 + Math.floor(tick * 28) * 7.13) * wild;
        ctx.lineTo(a.x0 + dx * p - dy / d * j, a.y0 + dy * p + dx / d * j);
      }
      ctx.lineTo(a.x1, a.y1);
    }
  };
  const left = Math.max(...arcs.map(a => a.life / a.max));
  ctx.globalCompositeOperation = 'lighter';
  path();
  ctx.globalAlpha = 0.28 * left; ctx.strokeStyle = '#6a4bff'; ctx.lineWidth = 18; ctx.stroke();
  ctx.globalAlpha = 0.75 * left; ctx.strokeStyle = ZAP_COLOR; ctx.lineWidth = 7; ctx.stroke();
  ctx.globalAlpha = Math.min(1, left * 1.4); ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 2.6; ctx.stroke();
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
}

function drawPlants() {
  for (const p of plants) {
    const dx = p.x - robot.x, dy = p.y - 14 - robot.y, d = Math.hypot(dx, dy);
    let push = robot.lamp > 0.1 && d < 62 ? (dx < 0 ? -1 : 1) * (1 - d / 62) * 1.1 : 0;
    for (const w of blasts) {                          // flattened as the blast rolls past
      const away = Math.hypot(p.x - w.x, p.y - w.y);
      if (away < w.r && away > w.r - 130) push = (p.x < w.x ? -1 : 1) * 1.7;
    }
    p.lean += (push - p.lean) * 0.16;
    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.rotate(Math.sin(tick * 1.3 + p.phase + p.x * 0.01) * 0.07 + p.lean);
    ctx.scale(p.size, p.size);
    ctx.drawImage(plantSprites[p.kind], -30, -57, 60, 60);
    ctx.restore();
  }
}

function drawAir() {          // lamp haze and drifting pollen
  if (robot.lamp < 0.02) return;
  const [lx, ly] = lampSpot(), power = Math.min(1, robot.lamp);
  ctx.globalCompositeOperation = 'lighter';
  stampGlow(ctx, '#ff9d45', lx, ly, 230, 0.15 * power);
  for (const m of motes) {
    const a = m.a + tick * m.s * 0.5, d = m.d + Math.sin(tick * m.s * 2 + m.p) * 26;
    const twinkle = 0.55 + 0.45 * Math.sin(tick * 2 + m.p);
    stampGlow(ctx, '#ffe6a8', lx + Math.cos(a) * d, ly + Math.sin(a) * d * 0.8, m.r, 0.7 * power * twinkle * (1 - d / 270));
  }
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
}

function drawBugs() {
  const [lx, ly] = lampSpot();
  ctx.fillStyle = 'rgba(3,8,16,0.42)';                 // shadows stretch away from the lamp
  ctx.beginPath();
  for (const b of bugs) {
    const dx = b.x - lx, dy = b.y - ly, d = Math.hypot(dx, dy) || 1;
    const near = robot.lamp * Math.max(0, 1 - d / LAMP_REACH), a = Math.atan2(dy, dx), long = b.r * (1 + near * 0.9);
    const x = b.x + dx / d * near * b.r * 1.5, y = b.y + dy / d * near * b.r * 1.5 + 4;
    ctx.moveTo(x + Math.cos(a) * long, y + Math.sin(a) * long);
    ctx.ellipse(x, y, long, b.r * 0.95, a, 0, TAU);
  }
  ctx.fill();

  ctx.globalCompositeOperation = 'lighter';
  for (const b of bugs) {
    const pulse = b.hit > 0 ? 1 : 0.5 + 0.13 * Math.sin(tick * 5 + b.phase);
    const main = BUG_LOOKS[b.look].main, wide = b.kind === 'boss' ? 2.1 : b.hit > 0 ? 4.6 : b.kind === 'big' ? 2.3 : 3.1;
    stampGlow(ctx, main, b.x, b.y, b.r * wide, pulse);
    if (b.kind === 'fast') for (let i = 1; i < 5; i++) {   // a fiery streak
      stampGlow(ctx, main, b.x - Math.cos(b.angle) * i * 13, b.y - Math.sin(b.angle) * i * 13, 25 - i * 4, 0.75 - i * 0.15);
    }
  }
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';

  for (let look = 0; look < BUG_LOOKS.length; look++) {   // all legs of one color in one go
    ctx.lineWidth = look > BIG_LOOK ? 9 : look === BIG_LOOK ? 5.5 : 3;
    ctx.strokeStyle = BUG_LOOKS[look].leg;
    ctx.beginPath();
    for (const b of bugs) {
      if (b.look !== look) continue;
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
  }

  for (const b of bugs) if (b.mass > 1) drawBody(b);   // small bugs climb over big ones
  for (const b of bugs) if (b.mass <= 1) drawBody(b);
}

function drawBody(b) {
  const box = BUG_BOX * b.r / BUG_R;
  const stage = b.broken ? 2 : b.health < b.full * 0.8 ? 1 : 0;
  const body = b.kind === 'big' ? bigSprites[stage] : bugSprites[b.look], white = flashSprites[b.look];
  const stamp = picture => ctx.drawImage(picture, -box / 2, -box / 2, box, box);
  ctx.save();
  ctx.translate(b.x, b.y);
  if (b.kind === 'boss') {
    const dying = b.hit > 0, tremble = dying ? 5 : b.mode === 'aim' ? 2.5 : 0;
    const puff = dying ? 1 + 0.16 * (1 - b.hit) : b.mode === 'brood' ? 1.07 + 0.05 * Math.sin(tick * 30) : 1;
    ctx.translate(rand(-tremble, tremble), rand(-tremble, tremble));
    ctx.rotate(b.angle);
    if (b.mode === 'charge') ctx.scale(1.1, 0.93);
    ctx.scale(puff, puff);
    stamp(body);
    const heat = dying ? (Math.sin(tick * 45) > 0 ? 0.95 : 0.2) : b.hurt > 0 ? 0.4 : 0;
    if (heat) { ctx.globalAlpha = heat; stamp(white); }
  } else if (b.hit > 0) {     // squashed along the shot, swelling until it bursts
    const swell = 1.12 + 0.3 * (1 - b.hit / b.hitFor);
    ctx.rotate(b.hitAngle);
    ctx.scale(swell * 0.86, swell * 1.14);
    ctx.rotate(b.angle - b.hitAngle);
    stamp(white);
  } else {
    ctx.rotate(b.angle);
    stamp(b.hurt > 0 && b.kind !== 'big' ? white : body);
    if (b.hurt > 0 && b.kind === 'big') { ctx.globalAlpha = 0.6; stamp(white); }
  }
  ctx.restore();
}

function drawWarnings() {     // the path a boss is about to charge along
  for (const b of bugs) {
    if (b.mode !== 'aim' || b.kind !== 'boss' || b.hit > 0) continue;
    const long = CHARGE_SPEED * 0.75 + b.r, half = b.r * 0.8, locked = b.timer < 0.32;
    ctx.save();
    ctx.translate(b.x, b.y);
    ctx.rotate(b.angle);
    const fade = ctx.createLinearGradient(0, 0, long, 0);
    fade.addColorStop(0, '#ff3a4a'); fade.addColorStop(0.75, '#ff3a4a'); fade.addColorStop(1, '#ff3a4a00');
    ctx.fillStyle = ctx.strokeStyle = fade;
    ctx.globalAlpha = locked ? 0.42 : 0.2;
    ctx.fillRect(0, -half, long, half * 2);
    ctx.globalAlpha = locked ? 1 : 0.6;
    ctx.lineWidth = 7;
    ctx.beginPath();
    for (let x = (tick * 320) % 70 + 20; x < long; x += 70) { ctx.moveTo(x, -half * 0.45); ctx.lineTo(x + 24, 0); ctx.lineTo(x, half * 0.45); }
    ctx.stroke();
    ctx.restore();
  }
}

function drawShots() {
  ctx.globalCompositeOperation = 'lighter';
  for (const s of shots) {
    ctx.save();
    ctx.translate(s.x, s.y);
    ctx.rotate(Math.atan2(s.vy, s.vx));
    ctx.scale(Math.min(1, 0.35 + s.age * 9), 1);       // the bolt stretches out as it leaves the blaster
    ctx.drawImage(boltSprite, 20 - BOLT_LONG, -BOLT_WIDE / 2, BOLT_LONG, BOLT_WIDE);
    ctx.restore();
  }
  ctx.globalCompositeOperation = 'source-over';
}

function drawVines() {
  const d = vines.deep;
  ctx.drawImage(vines.top, 0, 0, W, d);
  ctx.save(); ctx.translate(W, H); ctx.rotate(Math.PI); ctx.drawImage(vines.bottom, 0, 0, W, d); ctx.restore();
  ctx.save(); ctx.translate(0, H); ctx.rotate(-Math.PI / 2); ctx.drawImage(vines.left, 0, 0, H, d); ctx.restore();
  ctx.save(); ctx.translate(W, 0); ctx.rotate(Math.PI / 2); ctx.drawImage(vines.right, 0, 0, H, d); ctx.restore();
}

// ---------- The robot ----------
function drawLantern(f) {
  const hx = -f * 35, hy = -31;
  ctx.beginPath();                                     // pole from the backpack
  ctx.moveTo(-f * 10, 13);
  ctx.quadraticCurveTo(-f * 25, 4, -f * 24, -20);
  ctx.quadraticCurveTo(-f * 24, -40, -f * 31, -39);
  ctx.quadraticCurveTo(hx, -38, hx, hy);
  ctx.strokeStyle = INK; ctx.lineWidth = 5.5; ctx.stroke();
  ctx.strokeStyle = '#c98a4b'; ctx.lineWidth = 2.6; ctx.stroke();

  ctx.save();
  ctx.translate(hx, hy);
  ctx.rotate(robot.swing);
  ctx.globalCompositeOperation = 'lighter';
  stampGlow(ctx, '#ffb84a', 0, 11, 40, 0.85 * Math.min(1, robot.lamp));
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  roundBox(ctx, -6.5, 4, 13, 15, 4.5);
  ctx.fillStyle = '#ffd870'; ctx.fill();
  ctx.strokeStyle = INK; ctx.lineWidth = 2.2; ctx.stroke();
  ctx.fillStyle = '#fffbe6';
  ctx.beginPath(); ctx.ellipse(0, 12, 3.4, 5.2, 0, 0, TAU); ctx.fill();
  ctx.fillStyle = '#b8733a';
  roundBox(ctx, -7.5, 0.5, 15, 5, 2); ctx.fill(); ctx.stroke();
  roundBox(ctx, -7.5, 17.5, 15, 4, 2); ctx.fill(); ctx.stroke();
  ctx.restore();
}

function drawArm() {
  ctx.save();
  ctx.translate(0, 9);
  ctx.rotate(robot.aim);
  const out = 12 - robot.kick * 6;
  ctx.strokeStyle = INK; ctx.lineWidth = 2.4;
  roundBox(ctx, out, -5.5, 15, 11, 4);
  ctx.fillStyle = '#e8924a'; ctx.fill(); ctx.stroke();
  roundBox(ctx, out + 12, -7, 7, 14, 3);
  ctx.fillStyle = '#ffc56b'; ctx.fill(); ctx.stroke();
  dot(ctx, out + 6, 0, 2.2, '#fff3c4');
  if (robot.kick > 0.3) {
    ctx.globalCompositeOperation = 'lighter';
    stampGlow(ctx, GOLD, out + 24, 0, 30 * robot.kick, 1, true);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }
  ctx.restore();
}

function drawLegs(moving) {
  const dx = clamp(robot.vx / ROBOT_SPEED, -1, 1), dy = clamp(robot.vy / ROBOT_SPEED, -1, 1);
  for (const i of [-1, 1]) {
    const p = robot.step * 1.5 + (i > 0 ? Math.PI : 0);
    const swing = Math.sin(p) * moving, lift = Math.max(0, Math.cos(p)) * moving;
    const hipX = i * 6.5, hipY = 17;
    const footX = i * 8 + dx * swing * 11, footY = 29 + dy * swing * 5 - lift * 8;
    const kneeX = (hipX + footX) / 2 + i * 1.5 + dx * lift * 5, kneeY = (hipY + footY) / 2 - lift * 2;
    ctx.beginPath(); ctx.moveTo(hipX, hipY); ctx.lineTo(kneeX, kneeY); ctx.lineTo(footX, footY - 1);
    ctx.strokeStyle = INK; ctx.lineWidth = 8; ctx.stroke();
    ctx.strokeStyle = '#a9bcc4'; ctx.lineWidth = 3.8; ctx.stroke();
    dot(ctx, kneeX, kneeY, 2.4, '#e9f3f2');
    ctx.fillStyle = '#f0964a'; ctx.strokeStyle = INK; ctx.lineWidth = 2.4;
    ctx.beginPath(); ctx.ellipse(footX + dx * 2.5, footY + 1, 7.6, 4.8, dx * lift * -0.35, 0, TAU); ctx.fill(); ctx.stroke();
  }
}

function drawFace() {
  roundBox(ctx, -16.5, -21, 33, 21.5, 9);
  ctx.fillStyle = '#0f2233'; ctx.fill();
  ctx.strokeStyle = '#8f8a78'; ctx.lineWidth = 1.6; ctx.stroke();
  const x = robot.lookX, y = -12.5 + robot.lookY, mint = '#86ffe6';
  ctx.globalCompositeOperation = 'lighter';
  stampGlow(ctx, '#38d8c0', x, y + 2, 20, 0.38);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  ctx.strokeStyle = ctx.fillStyle = mint;
  ctx.lineWidth = 2.4;
  const hurt = safe > SAFE_TIME - 0.7, scared = robot.fear > 0.5;
  ctx.beginPath();
  if (hurt) {                                          // > <
    ctx.moveTo(x - 9.5, y - 4); ctx.lineTo(x - 4.5, y - 0.5); ctx.lineTo(x - 9.5, y + 3);
    ctx.moveTo(x + 9.5, y - 4); ctx.lineTo(x + 4.5, y - 0.5); ctx.lineTo(x + 9.5, y + 3);
    ctx.stroke();
  } else {
    const open = robot.blink < 0 ? 0.7 : scared ? 5.2 : 4.4, wide = scared ? 3.9 : 3.3;
    ctx.ellipse(x - 7, y - 0.5, wide, open, 0, 0, TAU);
    ctx.moveTo(x + 7 + wide, y - 0.5);
    ctx.ellipse(x + 7, y - 0.5, wide, open, 0, 0, TAU);
    ctx.fill();
    if (robot.blink >= 0) { dot(ctx, x - 6, y - 2.4, 1.2, '#ffffff'); dot(ctx, x + 8, y - 2.4, 1.2, '#ffffff'); }
  }
  ctx.lineWidth = 1.9;
  ctx.beginPath();                                     // mouth
  if (hurt) { ctx.moveTo(x - 3.5, y + 7.5); ctx.quadraticCurveTo(x, y + 4.5, x + 3.5, y + 7.5); }
  else if (scared) ctx.ellipse(x, y + 6.5, 1.8, 2.1, 0, 0, TAU);
  else ctx.arc(x, y + 3.6, 3.4, 0.35, Math.PI - 0.35);
  ctx.stroke();
  if (!hurt) { dot(ctx, x - 11.5, y + 5, 1.9, '#ff7f9db0'); dot(ctx, x + 11.5, y + 5, 1.9, '#ff7f9db0'); }
}

function drawRobot() {
  if (state === 'dying' || state === 'over') return;
  const moving = Math.min(1, Math.hypot(robot.vx, robot.vy) / ROBOT_SPEED);
  const bob = Math.abs(Math.cos(robot.step * 1.5)) * 3.2 * moving + Math.sin(tick * 2.4) * 0.7 * (1 - moving);
  const f = robot.side;

  ctx.fillStyle = 'rgba(3,8,16,0.5)';
  ctx.beginPath(); ctx.ellipse(robot.x + f * 5, robot.y + 34, 23, 8, 0, 0, TAU); ctx.fill();

  if (robot.charge > 0) {     // a mint glow each time a gem comes in
    ctx.globalCompositeOperation = 'lighter';
    stampGlow(ctx, GEM_COLOR, robot.x, robot.y, 62, 0.55 * robot.charge);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }

  if (safe > 0) {             // a ring of light shows how long the safety lasts
    ctx.beginPath();
    ctx.arc(robot.x, robot.y, 45, -Math.PI / 2, -Math.PI / 2 + TAU * safe / SAFE_TIME);
    ctx.strokeStyle = '#86ffe640'; ctx.lineWidth = 10; ctx.stroke();
    ctx.strokeStyle = '#d6fff6'; ctx.lineWidth = 3; ctx.stroke();
  }

  ctx.save();
  ctx.translate(robot.x, robot.y);
  ctx.scale(1.1, 1.1);
  drawLegs(moving);
  ctx.translate(0, -bob);
  ctx.rotate(clamp(robot.vx / ROBOT_SPEED, -1, 1) * 0.12);
  drawLantern(f);
  const armBehind = Math.sin(robot.aim) < -0.25;
  if (armBehind) drawArm();

  ctx.strokeStyle = INK; ctx.lineWidth = 2.6;
  roundBox(ctx, -12.5, 2, 25, 18, 7.5);                // body
  ctx.fillStyle = '#d9c9a5'; ctx.fill(); ctx.stroke();
  roundBox(ctx, -6, 9, 12, 6, 3);
  ctx.fillStyle = '#4fae9f'; ctx.fill();

  for (const s of [-1, 1]) { dot(ctx, s * 21.5, -10, 5, '#e8924a'); ctx.stroke(); }   // ears
  roundBox(ctx, -21.5, -27, 43, 32, 13.5);             // head, warm on the side of the lamp
  const metal = ctx.createLinearGradient(-f * 22, -20, f * 22, 6);
  metal.addColorStop(0, '#fff4d2');
  metal.addColorStop(0.55, '#efe2c2');
  metal.addColorStop(1, '#a9a9ab');
  ctx.fillStyle = metal; ctx.fill(); ctx.strokeStyle = INK; ctx.lineWidth = 2.6; ctx.stroke();
  const sway = clamp(-robot.vx / ROBOT_SPEED, -1, 1) * 0.45 + Math.sin(tick * 2) * 0.06;   // a sprout growing on top
  ctx.save();
  ctx.translate(0, -27);
  ctx.rotate(sway);
  ctx.strokeStyle = '#5fae4c'; ctx.lineWidth = 2.6;
  ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(0, -8); ctx.stroke();
  leaf(ctx, 0, -7, 13, 5, -0.55, '#93dc62', '#4f9440');
  leaf(ctx, 0, -7, 11, 4.4, Math.PI + 0.6, '#7bc955', '#4f9440');
  ctx.restore();
  drawFace();
  if (!armBehind) drawArm();
  ctx.restore();
}

function drawEffects() {
  ctx.globalCompositeOperation = 'lighter';
  for (const p of bits) {
    const left = p.life / p.max;
    stampGlow(ctx, p.color, p.x, p.y, p.r * 2.8 * Math.min(1, left * 1.5), Math.min(1, left * 2), true);
  }
  for (const w of blasts) {
    const left = 1 - w.r / w.reach;
    ctx.beginPath(); ctx.arc(w.x, w.y, w.r, 0, TAU);
    ctx.globalAlpha = 0.3 * Math.min(1, left * 2);
    ctx.strokeStyle = w.color; ctx.lineWidth = 14 + 34 * left; ctx.stroke();
    ctx.globalAlpha = Math.min(1, left * 2);
    ctx.strokeStyle = '#e2fff8'; ctx.lineWidth = 2 + 7 * left; ctx.stroke();
  }
  for (const r of rings) {
    const left = r.life / r.max;
    ctx.globalAlpha = left;
    ctx.strokeStyle = r.color;
    ctx.lineWidth = 1 + 6 * left;
    ctx.beginPath(); ctx.arc(r.x, r.y, r.r, 0, TAU); ctx.stroke();
  }
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
}

function drawBossBar() {      // measured in screen pixels, across the top under the hearts
  const tint = BUG_LOOKS[bossLook].main, slide = 1 - (1 - bossSlide) ** 3;
  const x = 38, y = hudBottom + 27 - (1 - slide) * 60, long = innerWidth - x - 16;
  const bar = (share, color) => {
    const wide = long * share;
    if (wide < 1) return;
    ctx.fillStyle = color;
    roundBox(ctx, x, y - 8, wide, 16, Math.min(8, wide / 2));
    ctx.fill();
  };
  ctx.globalAlpha = slide * (robot.y * scale < y + 40 ? 0.45 : 1);   // never hide the robot behind it
  ctx.fillStyle = INK;
  roundBox(ctx, x - 3, y - 11, long + 6, 22, 11);
  ctx.fill();
  bar(1, '#33192b');
  bar(bossTrail, '#fff3d6');                            // the chunk you just knocked off
  bar(Math.max(0, bossLeft), tint);
  if (long * bossLeft > 14) {
    ctx.fillStyle = '#ffffff59';
    roundBox(ctx, x + 5, y - 5.5, long * bossLeft - 10, 4, 2);
    ctx.fill();
  }
  ctx.translate(x - 1, y);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(bugSprites[bossLook], -26, -26, 52, 52);
  ctx.globalAlpha = 1;
}

function drawWarning() {
  const size = clamp(Math.min(innerWidth, innerHeight) * 0.08, 30, 54), beat = Math.sin(tick * 9);
  ctx.translate(innerWidth / 2, innerHeight * 0.27);
  ctx.globalCompositeOperation = 'lighter';
  ctx.globalAlpha = 0.45 + 0.15 * beat;
  ctx.drawImage(glow('#ff2f55'), -size * 6.5, -size * 1.9, size * 13, size * 3.8);
  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = 1;
  ctx.scale(1 + 0.03 * beat, 1 + 0.03 * beat);
  ctx.font = '800 ' + size + 'px ui-rounded, "SF Pro Rounded", "Nunito", system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.strokeStyle = INK;
  ctx.lineWidth = size * 0.2;
  ctx.strokeText('Giant bug incoming!', 0, 2);
  ctx.fillStyle = '#ff7f8f';
  ctx.fillText('Giant bug incoming!', 0, 0);
}

function draw() {
  const k = scale * dpr, w = canvas.width, h = canvas.height;
  // The whole picture shakes. Zooming in a touch keeps its edges out of sight.
  const s = calm.matches ? 0 : shake * shake * 17;
  const zoom = 1 + 2.1 * s / Math.min(W, H);
  ctx.setTransform(k * zoom, 0, 0, k * zoom,
    (rand(-s, s) - W * (zoom - 1) / 2) * k, (rand(-s, s) - H * (zoom - 1) / 2) * k);
  ctx.lineCap = ctx.lineJoin = 'round';
  ctx.drawImage(ground, 0, 0, W, H);
  drawSplats();
  drawPlants();
  drawLight();
  ctx.globalCompositeOperation = 'multiply';
  ctx.drawImage(lightMap, 0, 0, lightMap.width * LIGHT_CELL, lightMap.height * LIGHT_CELL);
  ctx.globalCompositeOperation = 'source-over';

  drawWetSplats();
  drawAir();
  drawWarnings();
  drawGems();
  drawBugs();
  drawShots();
  drawLightning();
  drawVines();
  drawSaws();
  drawRobot();
  drawEffects();

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  if (flash > 0) {
    ctx.globalAlpha = flash * 0.62;
    ctx.drawImage(hurtEdge, 0, 0, w, h);
    ctx.globalAlpha = 1;
  }
  if (bossLeft >= 0 && state !== 'over') { ctx.setTransform(dpr, 0, 0, dpr, 0, 0); drawBossBar(); }
  if (warned && state !== 'over') { ctx.setTransform(dpr, 0, 0, dpr, 0, 0); drawWarning(); }
  if (stick && state === 'playing') {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = 'rgba(255,236,196,0.08)';
    ctx.strokeStyle = 'rgba(255,236,196,0.3)';
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(stick.x0, stick.y0, STICK, 0, TAU); ctx.fill(); ctx.stroke();
    ctx.fillStyle = 'rgba(255,236,196,0.4)';
    ctx.beginPath(); ctx.arc(stick.x, stick.y, 22, 0, TAU); ctx.fill();
  }
}
