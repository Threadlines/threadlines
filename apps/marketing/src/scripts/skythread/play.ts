import { trackGuidePlay } from "../../lib/analytics";
import { gamesGuidePath, flightLabels as labels } from "../../lib/vibeCodingGamesGuide";
import { Flight, STEP, HEIGHT } from "./flight";
import { createSky } from "./sky";

const root = document.querySelector<HTMLElement>("#skythread")!;
const canvas = root.querySelector("canvas")!;
const launch = root.querySelector<HTMLButtonElement>("#launch")!;
const pauseButton = root.querySelector<HTMLButtonElement>("#pause")!;
const restart = root.querySelector<HTMLButtonElement>("#restart")!;
const score = root.querySelector("#score")!;
const best = root.querySelector("#best")!;
const lives = root.querySelector("#lives")!;
const status = root.querySelector('[role="status"]')!;
const sky = createSky(canvas);
let flight = new Flight();
let record = 0;
let keyHeld = false;
let pointer: number | null = null;
let lastTime = 0;
let remainder = 0;
let feedback: ReturnType<Flight["step"]>;
let age = 0;
const trail: [number, number][] = [];
let frame = 0;

function draw() {
  sky.draw(flight, trail, feedback, age);
}

function updateHud() {
  score.textContent = String(flight.score);
  lives.textContent = String(flight.lives);
  record = Math.max(record, flight.score);
  best.textContent = String(record);
}

function stop(mode: "over" | "paused") {
  cancelAnimationFrame(frame);
  keyHeld = false;
  pointer = null;
  root.dataset.mode = mode;
  const focusLaunch = root.contains(document.activeElement);
  pauseButton.disabled = true;
  status.textContent =
    mode === "over" ? `${labels.over} · ${labels.score} ${flight.score}` : labels.paused;
  launch.querySelector("span")!.textContent = mode === "over" ? labels.again : labels.resume;
  if (focusLaunch) launch.focus({ preventScroll: true });
}

function pause() {
  if (root.dataset.mode === "playing") stop("paused");
}

function advance(seconds: number) {
  remainder += seconds;
  while (remainder >= STEP && root.dataset.mode === "playing") {
    remainder -= STEP;
    const event = flight.step(keyHeld || pointer !== null);
    trail.push([flight.distance, flight.y]);
    if (trail.length > 94) trail.shift();
    age += STEP;
    if (event) {
      feedback = event;
      age = 0;
      updateHud();
      if (!flight.lives) stop("over");
    }
  }
  draw();
}

function tick(now: number) {
  advance(Math.max(0, Math.min(0.08, (now - lastTime) / 1000)));
  lastTime = now;
  if (root.dataset.mode === "playing") frame = requestAnimationFrame(tick);
}

function start(resume: boolean) {
  const first = root.dataset.mode === "ready";
  cancelAnimationFrame(frame);
  if (!resume) {
    flight = new Flight();
    feedback = undefined;
    trail.length = 0;
    updateHud();
  }
  keyHeld = false;
  pointer = null;
  remainder = 0;
  lastTime = performance.now();
  root.dataset.mode = "playing";
  pauseButton.disabled = false;
  restart.disabled = false;
  canvas.focus({ preventScroll: true });
  frame = requestAnimationFrame(tick);
  if (first) trackGuidePlay(gamesGuidePath);
}

// A held Space can keep repeating after focus moves from the plane to the button.
launch.addEventListener("keydown", (event) => {
  if (event.code === "Space" && event.repeat) event.preventDefault();
});
launch.addEventListener("click", () => start(root.dataset.mode === "paused"));
pauseButton.addEventListener("click", pause);
restart.addEventListener("click", () => start(false));
canvas.addEventListener("pointerdown", (event) => {
  if (!event.isPrimary || event.button !== 0 || root.dataset.mode !== "playing") return;
  canvas.focus({ preventScroll: true });
  canvas.setPointerCapture(event.pointerId);
  pointer = event.pointerId;
});
function release(event: PointerEvent) {
  if (pointer === event.pointerId) pointer = null;
}
canvas.addEventListener("pointerup", release);
canvas.addEventListener("pointercancel", release);
canvas.addEventListener("lostpointercapture", release);
canvas.addEventListener("contextmenu", (event) => event.preventDefault());
canvas.addEventListener("keydown", (event) => {
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.code === "Space") {
    event.preventDefault();
    keyHeld = true;
  }
  if (event.repeat) return;
  if (event.code === "KeyP" || event.code === "Escape") pause();
  if (event.code === "KeyR") start(false);
  if (event.code === "KeyF" && document.fullscreenEnabled) {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void root.requestFullscreen();
  }
});
canvas.addEventListener("keyup", (event) => {
  if (event.code === "Space") keyHeld = false;
});
canvas.addEventListener("blur", () => {
  keyHeld = false;
});
root.addEventListener("focusout", (event) => {
  if (event.target !== launch && !root.contains(event.relatedTarget as Node | null)) pause();
});
window.addEventListener("blur", pause);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) pause();
});
new IntersectionObserver(([entry]) => {
  if (!entry?.isIntersecting) pause();
}).observe(canvas);
function resize() {
  sky.resize();
  draw();
}
new ResizeObserver(resize).observe(canvas);
document.addEventListener("tl-themechange", resize);
resize();

if (import.meta.env.DEV) {
  Object.assign(window, {
    render_game_to_text: () =>
      JSON.stringify({
        mode: root.dataset.mode,
        ...flight,
        climbing: keyHeld || pointer !== null,
        best: record,
        coordinates: "Ring x is distance ahead of plane, y increases down from top",
        height: HEIGHT,
        next: flight.ring(flight.passed),
      }),
    advanceTime: (ms: number) => {
      cancelAnimationFrame(frame);
      if (root.dataset.mode === "playing") advance(ms / 1000);
    },
  });
}
