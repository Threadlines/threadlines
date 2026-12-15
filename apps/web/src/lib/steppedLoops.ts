/**
 * Loops that never stop, shown fewer times a second than the screen refreshes.
 *
 * Anything that moves makes the browser draw the window again, and a loop
 * left to itself moves on every refresh of the screen: 120 to 144 times a
 * second on high-refresh displays, for a working dot that travels a fortieth
 * of a pixel between refreshes. Stepping compositor-driven loops to 30 poses
 * a second cuts that compositing work more than in half while keeping motion
 * smooth.
 *
 * A loop asks for this in CSS: `--loop-fps: 30` on its element (or one above
 * it) shows it 30 poses a second. The motion is the loop's own, with its
 * curves and its timing, only sampled.
 *
 * How: when such a loop starts, its progress is cut into steps (the
 * effect's own easing becomes `steps()`, which an animation applies before
 * its keyframes' easings) and its start moves onto a grid every stepped loop
 * shares, so they all change pose in the same frames and share those
 * redraws. Nothing is paused or driven from script. The browser still runs
 * each loop on the compositor where it ran before, so a busy page does not
 * stall it, and a loop this never reaches runs at full rate as before.
 *
 * Visible unfocused windows stay at the requested rate (for example, watching
 * a running chat side by side with an editor): Chromium still ticks active
 * `steps()` animations every display VSync anyway, so throttling down to 4 fps
 * saves little CPU while making the dots and sheen stutter visibly. When a
 * window is actually hidden or occluded (`document.visibilityState === "hidden"`),
 * Chromium halts compositor animation commits on its own.
 *
 * This module imports nothing, on purpose: the app loads it after startup
 * (main.tsx), and a module it shared with the startup code would be split
 * out of that code into a file of its own, growing what every start loads.
 */

/** The CSS custom property a loop sets to be stepped: poses a second. */
export const LOOP_FPS_PROPERTY = "--loop-fps";

/**
 * Cuts a loop's progress into `fps` poses a second, snaps its active duration
 * to an integer multiple of the pose interval when needed so loops with
 * different periods never drift apart, and moves its start (by half a pose at
 * most) onto the grid all stepped loops share.
 */
function stepLoop(animation: Animation, fps: number, baseDuration: number): void {
  const effect = animation.effect;
  if (!effect || animation.timeline !== document.timeline) return;
  const timing = effect.getComputedTiming();
  if (!Number.isFinite(baseDuration) || baseDuration <= 0) return;
  const pose = 1000 / fps;
  const steps = Math.max(1, Math.round(baseDuration / pose));
  const snappedDuration = steps * pose;
  effect.updateTiming({
    duration: Math.abs(snappedDuration - baseDuration) < 0.01 ? baseDuration : snappedDuration,
    easing: `steps(${steps})`,
  });
  const startTime = animation.startTime;
  if (typeof startTime !== "number") return;
  // The loop's first pose begins once its delay has passed: that moment goes on the grid.
  const past = (((startTime + (timing.delay ?? 0)) % pose) + pose) % pose;
  const shift = past <= pose / 2 ? -past : pose - past;
  if (Math.abs(shift) > 0.01) animation.startTime = startTime + shift;
}

/**
 * Steps every loop that asks for it (`--loop-fps`): the ones already
 * running, and each new one from the moment it starts. Returns the way to
 * stop: loops already stepped stay as they are.
 */
export function installSteppedLoops(): () => void {
  if (
    typeof document === "undefined" ||
    typeof document.getAnimations !== "function" ||
    typeof CSSAnimation === "undefined"
  ) {
    return () => {};
  }
  const stepped = new WeakSet<Animation>();

  /**
   * Steps a loop whose element asks for it. One that isn't running yet (no
   * start time: just made, or made paused) is left for the next event it
   * sends: its start, or the end of its first time around.
   */
  const adopt = (animation: Animation) => {
    if (stepped.has(animation) || !(animation instanceof CSSAnimation)) return;
    const effect = animation.effect;
    if (
      !(effect instanceof KeyframeEffect) ||
      !effect.target ||
      effect.pseudoElement ||
      effect.getTiming().iterations !== Number.POSITIVE_INFINITY ||
      typeof animation.startTime !== "number"
    ) {
      return;
    }
    const fps = Number.parseFloat(
      getComputedStyle(effect.target).getPropertyValue(LOOP_FPS_PROPERTY),
    );
    if (!(fps > 0)) return;
    const duration = Number(effect.getComputedTiming().duration);
    if (!Number.isFinite(duration) || duration <= 0) return;
    stepped.add(animation);
    stepLoop(animation, fps, duration);
  };
  const onLoopEvent = (event: AnimationEvent) => {
    if (!(event.target instanceof Element)) return;
    for (const animation of event.target.getAnimations()) adopt(animation);
  };

  document.addEventListener("animationstart", onLoopEvent, true);
  // A loop missed at its start (it began paused) is caught as it comes around.
  document.addEventListener("animationiteration", onLoopEvent, true);
  for (const animation of document.getAnimations()) adopt(animation);
  return () => {
    document.removeEventListener("animationstart", onLoopEvent, true);
    document.removeEventListener("animationiteration", onLoopEvent, true);
  };
}
