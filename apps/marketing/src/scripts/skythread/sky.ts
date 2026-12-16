import { HEIGHT, RADIUS, type Flight } from "./flight";

type Point = [number, number];
type Context = CanvasRenderingContext2D;

function polygon(c: Context, color: string, ...points: Point[]) {
  c.beginPath();
  for (const [x, y] of points) c.lineTo(x, y);
  c.closePath();
  c.fillStyle = color;
  c.fill();
}

function disc(c: Context, x: number, y: number, r: number, color: string) {
  c.beginPath();
  c.arc(x, y, r, 0, Math.PI * 2);
  c.fillStyle = color;
  c.fill();
}

// Cache the landscape as a repeating strip. Only the plane and rings move at full speed.
function landscape(dark: boolean) {
  const strip = document.createElement("canvas");
  const period = 640;
  strip.width = period * 4;
  strip.height = HEIGHT * 4;
  const c = strip.getContext("2d")!;
  c.scale(4, 4);
  const ridge = (x: number, layer: number) => {
    const t = (x / period) * Math.PI * 2;
    return (
      108 +
      layer * 18 +
      (15 - layer * 2) * Math.sin(3 * t + layer * 4) +
      8 * Math.cos(5 * t + layer) +
      5 * Math.sin(11 * t + layer) +
      2 * Math.sin(29 * t) +
      Math.sin(61 * t)
    );
  };
  const colors = dark ? ["#464879", "#303763", "#192c4b"] : ["#dfac9d", "#ae8799", "#615e80"];
  for (const [layer, color] of colors.entries()) {
    const points: Point[] = [];
    for (let x = 0; x <= period; x++) points.push([x, ridge(x, layer)]);
    polygon(c, color, [0, HEIGHT], ...points, [period, HEIGHT]);
    if (layer === 0) {
      for (let x = 0; x < period; x += 2) {
        const y = ridge(x, layer);
        const end = x + 2;
        polygon(
          c,
          dark ? "#8481ae" : "#ffdeba",
          [x, y],
          [end, ridge(end, layer)],
          [end - 6, y + Math.max(0, (105 - y) * 0.55 + Math.sin(x) * 3)],
        );
      }
    }
  }
  const water = c.createLinearGradient(0, 145, 0, HEIGHT);
  water.addColorStop(0, dark ? "#706596" : "#ffd0a3");
  water.addColorStop(1, dark ? "#1b3156" : "#8880a0");
  c.fillStyle = water;
  c.fillRect(0, 145, period, 35);
  for (let i = 0; i < 440; i++) {
    c.fillStyle = i % 2 ? "#ffffff40" : "#271f5326";
    c.fillRect((i * 43) % period, 146 + ((i * 13.51) % 34), 2 + (i % 13), 0.45);
  }
  for (let bank = 0; bank < 2; bank++) {
    const color = dark ? ["#172340", "#0a162b"][bank]! : ["#42476b", "#232e4a"][bank]!;
    for (let x = 0; x < period; x++) {
      const y = ridge(x, bank + 3) + 9 + bank * 2;
      c.fillStyle = color;
      c.fillRect(x, y, 1, HEIGHT);
      if (x % 3 === 0) {
        const h = (7 + Math.sin(x * 3.9) * 4 + Math.cos(x * 8) * 3) * (bank + 1);
        for (let level = 0; level < 3; level++) {
          const base = y - h * (0.56 - level * 0.32);
          const w = h * (0.1 + level * 0.04);
          polygon(c, color, [x - w, base], [x, base - h * 0.5], [x + w, base]);
        }
      }
    }
  }
  return strip;
}

export function createSky(canvas: HTMLCanvasElement) {
  const c = canvas.getContext("2d")!;
  let width = 0;
  let dark = false;
  let land: HTMLCanvasElement;
  function resize() {
    const scale = Math.min(devicePixelRatio, 3);
    canvas.width = Math.round(canvas.clientWidth * scale);
    canvas.height = Math.round(canvas.clientHeight * scale);
    if (!canvas.height || !canvas.width) return;
    width = (HEIGHT * canvas.width) / canvas.height;
    c.setTransform(canvas.height / HEIGHT, 0, 0, canvas.height / HEIGHT, 0, 0);
    const night =
      getComputedStyle(canvas).colorScheme === "dark" ||
      (getComputedStyle(canvas).colorScheme === "light dark" &&
        matchMedia("(prefers-color-scheme: dark)").matches);
    if (!land || dark !== night) land = landscape(night);
    dark = night;
  }

  function draw(flight: Flight, trail: Point[], feedback: "hit" | "miss" | undefined, age: number) {
    if (!canvas.height || !canvas.width) return;
    const { distance, y, velocity, passed } = flight;
    const x = width * 0.21;
    const sky = c.createLinearGradient(0, 0, 0, 135);
    sky.addColorStop(0, dark ? "#101b40" : "#709ace");
    sky.addColorStop(0.63, dark ? "#51487f" : "#ffccae");
    sky.addColorStop(1, dark ? "#ce7990" : "#fff2bd");
    c.fillStyle = sky;
    c.fillRect(0, 0, width, HEIGHT);
    const sun = width * 0.69;
    disc(c, sun, 65, 43, "#fff5ba16");
    disc(c, sun, 65, 32, "#fff5ba24");
    disc(c, sun, 65, 23, dark ? "#fff5e6" : "#fffac9");
    if (dark) {
      for (let i = 0; i < 85; i++)
        disc(c, (i * 53) % width, (i * 67) % 87, i % 3 === 0 ? 0.55 : 0.29, "#fffad5");
    }
    for (let i = 0; i < 14; i++) {
      const cx = ((i * 137 - ((distance * 0.06) % 700) + 700) % 700) - 80;
      const cy = ((i * 49) % 87) + 10;
      const cloud = dark ? "#bd96c930" : "#ffefd89e";
      polygon(
        c,
        cloud,
        [cx, cy],
        [cx + 20, cy - 3],
        [cx + 32, cy - 3],
        [cx + 41, cy - 6],
        [cx + 61, cy - 2],
        [cx + 80, cy],
        [cx + 45, cy + 1],
      );
      c.fillStyle = cloud;
      c.fillRect(cx + 12, cy + 3, 26, 0.6);
    }
    for (let offset = -((distance * 0.22) % 640); offset < width; offset += 640)
      c.drawImage(land, offset, 0, 640, HEIGHT);

    for (let i = passed; ; i++) {
      const ring = flight.ring(i);
      const rx = x + ring.x;
      if (rx > width + 16) break;
      c.beginPath();
      c.ellipse(rx, ring.y, 8, RADIUS, 0, 0, 2 * Math.PI);
      for (const [size, color] of [
        [5, "#884320"],
        [3.6, "#ffb31b"],
        [1.6, "#fff9ae"],
      ] as const) {
        c.lineWidth = size;
        c.strokeStyle = color;
        c.stroke();
      }
      const top = ring.y - RADIUS + 3;
      polygon(
        c,
        "#fffde1",
        [rx + 5, top - 6],
        [rx + 6, top - 1],
        [rx + 11, top],
        [rx + 6, top + 1],
        [rx + 5, top + 6],
        [rx + 4, top + 1],
        [rx - 1, top],
        [rx + 4, top - 1],
      );
    }

    c.lineCap = "round";
    for (let i = 1; i < trail.length; i++) {
      const [d, h] = trail[i - 1]!;
      const [next, ny] = trail[i]!;
      c.beginPath();
      c.moveTo(x + d - distance - 8, h);
      c.lineTo(x + next - distance - 8, ny);
      c.lineWidth = (2 * i) / trail.length;
      c.strokeStyle = "#fffbec";
      c.stroke();
    }
    if (feedback && age < 0.45) {
      const t = age / 0.45;
      const ring = flight.ring(passed - 1);
      for (let i = 0; i < 18; i++) {
        const angle = (i * Math.PI) / 9;
        const r = 10 + t * (13 + (i % 5) * 3);
        disc(
          c,
          x + ring.x + r * Math.cos(angle),
          ring.y + r * Math.sin(angle),
          2.6 * (1 - t),
          feedback === "miss" ? "#e54342" : i % 2 ? "#fff9c7" : "#ffa914",
        );
      }
      c.save();
      c.globalAlpha = Math.min(1, 3 * (1 - t));
      c.textAlign = "center";
      c.font = "bold 14px monospace";
      c.lineWidth = 3;
      c.strokeStyle = "#31223b";
      c.fillStyle = feedback === "miss" ? "#ffad9a" : "#fff9c7";
      const points = feedback === "miss" ? "×" : `+${flight.points}`;
      const top = ring.y - 18 - 10 * t;
      c.strokeText(points, x - 16, top);
      c.fillText(points, x - 16, top);
      c.restore();
    }
    c.save();
    c.translate(x, y);
    c.rotate(velocity * 0.0038 - 0.08);
    polygon(c, "#662637", [-20, -10], [20, 0], [-13, 11], [-10, 3]);
    polygon(c, "#ff603b", [-18, -9], [18, 0], [-9, 2]);
    polygon(c, "#fff9df", [-18, -9], [18, 0], [-15, -5]);
    polygon(c, "#a22333", [-9, 2], [18, 0], [-12, 10]);
    polygon(c, "#ff4728", [-4, 3], [18, 0], [-12, 10]);
    polygon(c, "#ffae66", [-4, 3], [18, 0], [-7, 6]);
    c.restore();
  }
  return { resize, draw };
}
