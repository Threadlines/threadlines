'use strict';

// Every sound is made here with code, so there are no sound files either.
// Browsers only allow sound after the first key press or tap, which is what wake() waits for.
const sound = (() => {
  let audio = null, master = null, hiss = null;
  let muted = recall('muted') === 'yes', hushed = false;
  let lastZap = 0, lastPop = 0, lastChime = 0, streak = 0;
  const SCALE = [0, 2, 4, 7, 9, 12, 14, 16, 19, 21, 24];

  function wake() {
    if (!audio) {
      const Audio = window.AudioContext || window.webkitAudioContext;
      if (!Audio) return;
      audio = new Audio();
      master = audio.createGain();
      master.gain.value = muted ? 0 : 0.8;
      const limit = audio.createDynamicsCompressor();     // keeps a busy moment from getting harsh
      limit.threshold.value = -16;
      limit.ratio.value = 6;
      master.connect(limit);
      limit.connect(audio.destination);
      hiss = audio.createBuffer(1, audio.sampleRate * 2, audio.sampleRate);
      const data = hiss.getChannelData(0);
      for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    }
    if (!hushed && audio.state !== 'running') audio.resume().catch(() => {});
  }
  const ready = () => audio && !muted && audio.state === 'running';

  // One sound's volume: up quickly to loud, then fading to nothing.
  function voice(at, loud, long, side = 0, rise = 0.004) {
    const gain = audio.createGain();
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(loud, at + rise);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + long);
    if (audio.createStereoPanner) {
      const pan = audio.createStereoPanner();
      pan.pan.value = Math.max(-0.6, Math.min(0.6, side));
      gain.connect(pan);
      pan.connect(master);
    } else gain.connect(master);
    return gain;
  }
  function tone(type, from, to, at, long, out) {
    const osc = audio.createOscillator();
    osc.type = type;
    osc.frequency.setValueAtTime(from, at);
    osc.frequency.exponentialRampToValueAtTime(to, at + long);
    osc.connect(out);
    osc.start(at);
    osc.stop(at + long + 0.02);
  }
  function noise(type, from, to, at, long, out) {
    const source = audio.createBufferSource(), filter = audio.createBiquadFilter();
    source.buffer = hiss;
    source.loop = true;
    filter.type = type;
    filter.frequency.setValueAtTime(from, at);
    filter.frequency.exponentialRampToValueAtTime(to, at + long);
    source.connect(filter);
    filter.connect(out);
    source.start(at, Math.random());
    source.stop(at + long + 0.02);
  }

  return {
    wake,
    get muted() { return muted; },
    setMuted(off) {
      muted = off;
      remember('muted', off ? 'yes' : 'no');
      if (master) master.gain.setTargetAtTime(off ? 0 : 0.8, audio.currentTime, 0.015);
    },
    hush(quiet) {             // freezes every sound while the game is paused
      hushed = quiet;
      if (audio) (quiet ? audio.suspend() : audio.resume()).catch(() => {});
    },
    zap(side) {
      if (!ready()) return;
      const at = audio.currentTime, gap = at - lastZap;
      if (gap < 0.05) return;
      lastZap = at;
      const loud = 0.085 * Math.min(1, 0.45 + gap * 1.6), pitch = 0.94 + Math.random() * 0.12;   // softer when firing fast
      const out = voice(at, loud, 0.13, side);
      tone('triangle', 1180 * pitch, 330 * pitch, at, 0.12, out);
      tone('sine', 1770 * pitch, 495 * pitch, at, 0.07, out);
    },
    pop(side, size) {
      if (!ready()) return;
      const at = audio.currentTime, big = size > 3;
      if (at - lastPop < 0.03 && !big) return;
      lastPop = at;
      const pitch = (0.88 + Math.random() * 0.24) / Math.min(size, 2.6), long = big ? 1.3 : 0.1 + size * 0.04;
      tone('sine', 520 * pitch, 95 * pitch, at, long * 0.8, voice(at, big ? 0.8 : 0.3, long, side));
      noise(big ? 'lowpass' : 'bandpass', 2100 * pitch, 480 * pitch, at, long * 0.7, voice(at, big ? 0.7 : 0.2, long * 0.8, side));
    },
    chime(side) {
      if (!ready()) return;
      const at = audio.currentTime;
      if (at - lastChime < 0.045) return;
      streak = at - lastChime < 0.7 ? streak + 1 : 0;      // gems picked up in a row climb the scale
      lastChime = at;
      const top = SCALE.length - 1, step = streak <= top ? streak : top - (streak % 3);
      const note = 1046.5 * 2 ** (SCALE[step] / 12);
      tone('sine', note, note, at, 0.4, voice(at, 0.11, 0.42, side));
      tone('sine', note * 2.76, note * 2.76, at, 0.16, voice(at, 0.022, 0.17, side));
    },
    rumble() {
      if (!ready()) return;
      const at = audio.currentTime, long = 3.2;
      const out = voice(at, 0.62, long, 0, 0.5);
      const growl = audio.createWaveShaper(), dark = audio.createBiquadFilter();
      growl.curve = Float32Array.from({ length: 257 }, (_, i) => Math.tanh((i / 128 - 1) * 3.2));   // grit, so small speakers can play it too
      dark.type = 'lowpass';
      dark.frequency.setValueAtTime(110, at);
      dark.frequency.exponentialRampToValueAtTime(460, at + 0.8);
      dark.frequency.exponentialRampToValueAtTime(90, at + long);
      growl.connect(dark);
      dark.connect(out);
      tone('sawtooth', 46, 34, at, long, growl);
      tone('sawtooth', 48.5, 35, at, long, growl);
      tone('sine', 92, 60, at, long, growl);
      const shaking = audio.createGain(), wobble = audio.createOscillator(), depth = audio.createGain();
      shaking.gain.value = 0.6;
      wobble.frequency.value = 11;
      depth.gain.value = 0.4;
      wobble.connect(depth);
      depth.connect(shaking.gain);
      shaking.connect(out);
      wobble.start(at);
      wobble.stop(at + long);
      noise('lowpass', 260, 90, at, long, shaking);
    },
  };
})();

for (const type of ['keydown', 'pointerdown', 'pointerup', 'touchend', 'click']) {
  addEventListener(type, () => sound.wake(), { capture: true, passive: true });
}

// ---------- Remembering things between visits ----------
function remember(name, value) {
  try { localStorage.setItem('robot-vs-bugs-' + name, value); } catch {}   // private windows may refuse
}
function recall(name) {
  try { return localStorage.getItem('robot-vs-bugs-' + name); } catch { return null; }
}
