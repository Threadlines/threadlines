/**
 * One-shot celebratory confetti burst rendered onto a self-cleaning overlay
 * canvas. Loaded lazily only after a confirmed GitHub star, and skipped under
 * `prefers-reduced-motion: reduce`.
 */

const COLORS = ["#3b82f6", "#10b981", "#f59e0b", "#ec4899", "#8b5cf6", "#14b8a6"] as const;

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  width: number;
  height: number;
  angle: number;
  angularVelocity: number;
  color: string;
  life: number;
  maxLife: number;
}

export function launchConfettiBurst(
  origin: { readonly x: number; readonly y: number } = { x: 0.86, y: 0.14 },
): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;

  const width = window.innerWidth;
  const height = window.innerHeight;
  if (width <= 0 || height <= 0) return;

  const canvas = document.createElement("canvas");
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  canvas.setAttribute("aria-hidden", "true");
  Object.assign(canvas.style, {
    position: "fixed",
    inset: "0",
    width: `${width}px`,
    height: `${height}px`,
    pointerEvents: "none",
    zIndex: "9999",
  });

  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.scale(dpr, dpr);
  document.body.appendChild(canvas);

  const originX = width * origin.x;
  const originY = height * origin.y;
  const particles: Particle[] = [];
  const count = 90;

  for (let i = 0; i < count; i += 1) {
    const theta = Math.random() * Math.PI * 2;
    const speed = 2.5 + Math.random() * 8.5;
    particles.push({
      x: originX,
      y: originY,
      vx: Math.cos(theta) * speed,
      vy: Math.sin(theta) * speed - 2.2,
      width: 5 + Math.random() * 4,
      height: 3 + Math.random() * 3,
      angle: Math.random() * Math.PI * 2,
      angularVelocity: (Math.random() - 0.5) * 0.28,
      color: COLORS[i % COLORS.length]!,
      life: 0,
      maxLife: 75 + Math.random() * 35,
    });
  }

  let frameId = 0;
  let lastTime = performance.now();

  const cleanup = () => {
    window.cancelAnimationFrame(frameId);
    canvas.remove();
  };

  const step = (now: number) => {
    const dt = Math.min((now - lastTime) / 16.667, 2.5);
    lastTime = now;
    ctx.clearRect(0, 0, width, height);

    let alive = 0;
    for (const p of particles) {
      p.life += dt;
      if (p.life >= p.maxLife) continue;
      alive += 1;

      p.vx *= Math.pow(0.97, dt);
      p.vy = p.vy * Math.pow(0.97, dt) + 0.34 * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.angle += p.angularVelocity * dt;

      const alpha = Math.max(0, 1 - Math.pow(p.life / p.maxLife, 2));
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.translate(p.x, p.y);
      ctx.rotate(p.angle);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.width / 2, -p.height / 2, p.width, p.height);
      ctx.restore();
    }

    if (alive > 0) {
      frameId = window.requestAnimationFrame(step);
    } else {
      cleanup();
    }
  };

  frameId = window.requestAnimationFrame(step);
}
