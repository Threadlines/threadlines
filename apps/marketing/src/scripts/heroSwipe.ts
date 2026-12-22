/**
 * The hero window's swipe (components/HeroWindow.astro): the app's own look
 * over the left of the window, the theme on the right, and a seam to drag
 * between them.
 *
 * `--hw-seam` on the window's wrapper is the seam's place, 0 to 100 across the
 * window. CSS clips the plain copy to it. The range input is the control for
 * keyboards and screen readers; the pointer drags anywhere on the window that
 * isn't the theme strip.
 *
 * Picking a theme draws the plain look across the window, changes the theme
 * behind it, and opens again once the new art draws.
 */

/** A visitor's own place only holds for the next pick if it leaves at least this much theme showing. */
const KEPT_SEAM_MAX = 60;
const COVER_MS = 240;
const OPEN_MS = 760;
/** How long a pick waits, covered, for the new art's first frame. */
const ART_WAIT_MS = 900;
/** A touch turns into a drag after this much sideways movement, so scrolling past never moves the seam. */
const TOUCH_SLOP_PX = 6;

export interface HeroSwipe {
  /** Covers the window, runs `change` behind the cover, and opens on the new theme. */
  readonly pick: (change: () => void) => void;
}

export function startHeroSwipe(input: {
  readonly wrap: HTMLElement;
  readonly win: HTMLElement;
  readonly reducedMotion: MediaQueryList;
}): HeroSwipe {
  const { wrap, win, reducedMotion } = input;
  const range = wrap.querySelector<HTMLInputElement>(".hw-swipe");
  const grab = wrap.querySelector<HTMLElement>(".hw-grab");
  if (!range || !grab) return { pick: (change) => change() };

  let turn = 0;
  let dragged = false;

  const move = (seam: number, ms = 0) => {
    wrap.style.setProperty("--hw-seam-ms", `${ms}ms`);
    wrap.style.setProperty("--hw-seam", String(seam));
  };
  /** Where the seam rests after a pick, until the visitor drags it. CSS knows: it depends on the window's layout. */
  const pickedSeam = () =>
    Number.parseFloat(getComputedStyle(wrap).getPropertyValue("--hw-picked-seam")) || 0;
  const rest = (seam: number) => {
    const value = Math.round(Math.min(100, Math.max(0, seam)));
    range.value = String(value);
    range.setAttribute("aria-valuetext", `${100 - value}% theme`);
  };
  rest(Number.parseFloat(getComputedStyle(wrap).getPropertyValue("--hw-seam")));

  /** The visitor moved the seam: anything still animating gives way, and picks open to this place from now on (see KEPT_SEAM_MAX). */
  const place = (seam: number) => {
    turn += 1;
    dragged = true;
    rest(seam);
    move(Number(range.value));
  };
  range.addEventListener("input", () => place(Number(range.value)));

  let pointer: number | null = null;
  let touchStart: number | null = null;
  const at = (event: PointerEvent) => {
    const box = win.getBoundingClientRect();
    return ((event.clientX - box.left) / box.width) * 100;
  };
  grab.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || !event.isPrimary) return;
    pointer = event.pointerId;
    touchStart = event.pointerType === "touch" ? event.clientX : null;
    if (touchStart !== null) return;
    grab.setPointerCapture(event.pointerId);
    place(at(event));
  });
  grab.addEventListener("pointermove", (event) => {
    if (event.pointerId !== pointer) return;
    if (touchStart !== null) {
      if (Math.abs(event.clientX - touchStart) < TOUCH_SLOP_PX) return;
      touchStart = null;
      grab.setPointerCapture(event.pointerId);
    }
    place(at(event));
  });
  const release = (event: PointerEvent) => {
    if (event.pointerId === pointer) pointer = null;
  };
  grab.addEventListener("pointerup", release);
  grab.addEventListener("pointercancel", release);

  const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
  const artDraws = async () => {
    const until = performance.now() + ART_WAIT_MS;
    while (win.dataset.art !== "live" && performance.now() < until) await wait(60);
  };

  return {
    pick(change) {
      const mine = ++turn;
      if (!dragged || Number(range.value) > KEPT_SEAM_MAX) rest(pickedSeam());
      if (reducedMotion.matches) {
        change();
        move(Number(range.value));
        return;
      }
      move(100, COVER_MS);
      void (async () => {
        await wait(COVER_MS);
        // A later pick or a drag took over: the theme still changes, the seam is theirs.
        const current = () => mine === turn;
        change();
        if (!current()) return;
        await artDraws();
        if (current()) move(Number(range.value), OPEN_MS);
      })();
    },
  };
}
