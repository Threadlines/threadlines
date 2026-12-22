/**
 * The footer's logo (components/FooterMark.astro): the Threadlines mark, opened up
 * around the wordmark. The agents' eight threads draw together into the mark's main
 * line, which runs over the name with its three dots, and the mark's branch falls past
 * the last letter to end as the accent node, where the wordmark's period would be
 * (docs/brand/README.md: with the mark, the node is the period).
 *
 * Every measure is in the units of a view's own width, so the lines meet the footer's
 * agent list at any size without a script.
 */

/** "Threadlines" in Schibsted Grotesk at 650, set 3% tight: 1000 units to the em, the baseline at y = 0. */
export const WORD = {
  left: 21,
  width: 5442,
  top: -777,
  height: 790,
  d: "M270 0V-586H21V-703H659V-586H409V0ZM709 0V-732H843V-404L834 -425Q857 -478 902 -509Q946 -540 1009 -540Q1070 -540 1109 -513Q1148 -485 1168 -437Q1187 -388 1187 -323V0H1054V-308Q1054 -374 1036 -406Q1017 -438 966 -438Q907 -438 875 -394Q843 -349 843 -260V0ZM1290 0V-527H1418V-410L1413 -425Q1438 -483 1483 -511Q1529 -540 1582 -540Q1597 -540 1612 -538Q1627 -535 1642 -529L1631 -414Q1600 -423 1571 -423Q1549 -423 1523 -415Q1497 -407 1474 -386Q1452 -366 1437 -328Q1423 -290 1423 -230V0ZM1914 13Q1837 13 1777 -21Q1716 -55 1682 -117Q1647 -179 1647 -264Q1647 -349 1681 -410Q1715 -472 1775 -506Q1835 -540 1913 -540Q1956 -540 2000 -527Q2045 -513 2082 -480Q2119 -447 2141 -387Q2164 -328 2164 -236H1732V-316H2045L2028 -289Q2025 -345 2008 -379Q1992 -413 1967 -429Q1941 -444 1909 -444Q1869 -444 1842 -422Q1815 -400 1801 -359Q1787 -318 1787 -263Q1787 -181 1818 -134Q1850 -87 1913 -87Q1956 -87 1986 -109Q2016 -131 2032 -174L2153 -142Q2135 -89 2098 -55Q2062 -21 2014 -4Q1966 13 1914 13ZM2388 12Q2337 12 2295 -6Q2253 -24 2228 -59Q2204 -94 2204 -146Q2204 -200 2236 -240Q2268 -280 2329 -301Q2391 -323 2480 -323H2557L2548 -310V-340Q2548 -395 2528 -422Q2507 -449 2460 -449Q2415 -449 2392 -425Q2368 -402 2364 -359L2226 -384Q2234 -428 2263 -463Q2292 -498 2343 -519Q2395 -540 2468 -540Q2537 -540 2584 -518Q2630 -495 2654 -446Q2678 -397 2678 -317V-126Q2678 -110 2683 -105Q2688 -99 2703 -99H2728V0H2662Q2609 0 2581 -27Q2553 -54 2553 -103V-131L2576 -123Q2569 -102 2556 -79Q2544 -55 2522 -35Q2500 -14 2467 -1Q2434 12 2388 12ZM2425 -81Q2461 -81 2488 -98Q2516 -114 2533 -148Q2549 -181 2549 -232V-242H2483Q2429 -242 2398 -228Q2367 -214 2355 -193Q2343 -172 2343 -152Q2343 -135 2350 -119Q2358 -103 2376 -92Q2394 -81 2425 -81ZM2979 13Q2913 13 2864 -21Q2815 -54 2789 -116Q2762 -178 2762 -265Q2762 -351 2789 -413Q2816 -474 2865 -507Q2913 -540 2980 -540Q3037 -540 3084 -513Q3131 -486 3159 -425L3145 -424V-732H3278V0H3152V-107L3154 -99Q3128 -42 3082 -15Q3036 13 2979 13ZM3025 -90Q3061 -90 3089 -108Q3118 -127 3134 -166Q3151 -204 3151 -263Q3151 -351 3115 -394Q3079 -438 3027 -438Q2971 -438 2938 -392Q2904 -345 2904 -262Q2904 -180 2936 -135Q2969 -90 3025 -90ZM3498 0Q3444 0 3414 -27Q3385 -54 3385 -103V-732H3518V-126Q3518 -110 3522 -105Q3527 -99 3542 -99H3585V0ZM3650 0V-527H3783V0ZM3717 -595Q3676 -595 3651 -620Q3626 -645 3626 -686Q3626 -727 3651 -752Q3676 -777 3717 -777Q3758 -777 3783 -752Q3808 -727 3808 -686Q3808 -645 3783 -620Q3758 -595 3717 -595ZM3892 0V-527H4020V-406L4016 -428Q4040 -479 4084 -509Q4128 -540 4191 -540Q4251 -540 4291 -513Q4330 -485 4350 -437Q4370 -388 4370 -323V0H4236V-315Q4236 -373 4216 -405Q4196 -438 4147 -438Q4091 -438 4058 -391Q4025 -344 4025 -248V0ZM4707 13Q4630 13 4570 -21Q4509 -55 4474 -117Q4439 -179 4439 -264Q4439 -349 4474 -410Q4508 -472 4568 -506Q4628 -540 4706 -540Q4749 -540 4793 -527Q4837 -513 4874 -480Q4911 -447 4934 -387Q4956 -328 4956 -236H4525V-316H4838L4821 -289Q4818 -345 4801 -379Q4785 -413 4759 -429Q4734 -444 4702 -444Q4662 -444 4635 -422Q4607 -400 4593 -359Q4580 -318 4580 -263Q4580 -181 4611 -134Q4643 -87 4706 -87Q4748 -87 4779 -109Q4809 -131 4824 -174L4946 -142Q4927 -89 4891 -55Q4854 -21 4807 -4Q4759 13 4707 13ZM5235 13Q5176 13 5124 -5Q5073 -23 5038 -60Q5003 -97 4993 -155L5116 -180Q5121 -132 5150 -108Q5179 -84 5230 -84Q5280 -84 5305 -105Q5331 -125 5331 -154Q5331 -179 5311 -197Q5292 -214 5248 -221L5196 -230Q5169 -234 5137 -242Q5106 -250 5079 -265Q5051 -281 5034 -307Q5016 -334 5016 -377Q5016 -429 5044 -465Q5072 -502 5121 -521Q5169 -540 5231 -540Q5290 -540 5337 -523Q5385 -505 5417 -472Q5448 -438 5458 -390L5333 -364Q5330 -386 5320 -405Q5310 -423 5289 -434Q5269 -445 5235 -445Q5196 -445 5172 -430Q5147 -414 5147 -386Q5147 -367 5159 -355Q5172 -342 5193 -335Q5215 -327 5244 -322L5301 -312Q5342 -305 5380 -288Q5417 -271 5440 -240Q5463 -210 5463 -159Q5463 -104 5434 -65Q5404 -27 5352 -7Q5301 13 5235 13Z",
};

export interface MarkSpec {
  readonly width: number;
  /** The wordmark's em. */
  readonly size: number;
  /** From one thread to the next where they leave the list, and a thread's own width. */
  readonly pitch: number;
  readonly thread: number;
  /** The mark's main line and branch. */
  readonly line: number;
  /** How far down the main line runs, and the radius of the threads' turn into it. */
  readonly drop: number;
  readonly turn: number;
  /** From the lowest thread to the tallest letter. */
  readonly gap: number;
  /** Where the threads have become one line: the mark's first dot, right over the dot of the i. */
  readonly join: number;
}

export const WIDE: MarkSpec = {
  width: 1152,
  size: 174,
  pitch: 3.7,
  thread: 2.86,
  line: 9,
  drop: 88,
  turn: 46,
  gap: 25,
  join: 643,
};

export const NARROW: MarkSpec = {
  width: 350,
  size: 52.4,
  pitch: 1.81,
  thread: 1.4,
  line: 3.6,
  drop: 42,
  turn: 23,
  gap: 10,
  join: 194,
};

export const THREADS = 8;
/** The mark's own proportions: the node, its halo and the dots, for a line 10 wide. */
const NODE = 15.5;
const HALO = 26;
const DOTS = [7.6, 9.2, 7.6] as const;
/** The mark's branch, for each unit down: across in the curve, then flat to the node. */
const CURVE = 52 / 64;
const RUN = 34 / 64;

const n = (value: number) => String(Math.round(value * 100) / 100);

export function footerMark(spec: MarkSpec, tail: number) {
  const { size, pitch, line, drop: y, turn, join, width } = spec;
  const scale = line / 10;
  const node = { r: NODE * scale, halo: HALO * scale, x: width - HALO * scale, y: 0 };
  const middle = (THREADS / 2) * pitch;
  const baseline = y + middle + spec.gap - (WORD.top * size) / 1000;
  node.y = baseline - node.r;
  const fall = node.y - y;
  const across = fall * CURVE;
  const landing = node.x - fall * RUN;
  const branchX = landing - across;

  // The first agent's thread is on the outside of the turn.
  const taper = middle + turn + pitch * 4;
  const strands = Array.from({ length: THREADS }, (_, k) => {
    const off = (k - (THREADS - 1) / 2) * pitch;
    const end = y - (off / pitch) * (line / THREADS);
    const bend = (join - taper) / 2;
    const r = turn - off;
    return [
      `M${n(middle + off)} 0`,
      `L${n(middle + off)} ${n(y - turn)}`,
      `A${n(r)} ${n(r)} 0 0 0 ${n(middle + turn)} ${n(y - off)}`,
      `L${n(taper)} ${n(y - off)}`,
      `C${n(taper + bend)} ${n(y - off)} ${n(join - bend)} ${n(end)} ${n(join)} ${n(end)}`,
    ].join("");
  });

  const curve = `C${n(branchX + across / 2)} ${n(y)} ${n(branchX + across / 2)} ${n(node.y)} ${n(landing)} ${n(node.y)}L${n(node.x)} ${n(node.y)}`;
  const last = node.x - node.halo * 0.8;
  const stops = [join, branchX, last, width + tail];
  return {
    strands,
    /** The main line, dot to dot and on to the page's edge. */
    trunk: [0, 1, 2].map((i) => `M${n(stops[i]!)} ${n(y)}L${n(stops[i + 1]!)} ${n(y)}`),
    branch: `M${n(branchX)} ${n(y)}${curve}`,
    /** From the join to the node: what an agent's color runs along. */
    route: `M${n(join)} ${n(y)}L${n(branchX)} ${n(y)}${curve}`,
    dots: [join, branchX, last].map((x, i) => ({ x, y, r: DOTS[i]! * scale })),
    node,
    word: { y: baseline + (WORD.top * size) / 1000, width: (WORD.width * size) / 1000 },
    height: baseline + node.halo - node.r,
  };
}

/**
 * The points along each of a stroke's paths, all at the same places as the first path's,
 * about `step` apart. It reads what this file writes: straight runs, arcs of a quarter
 * turn at most, and cubic curves.
 */
export function alongPaths(
  paths: ReadonlyArray<string>,
  step: number,
): ReadonlyArray<ReadonlyArray<readonly [number, number]>> {
  let counts: number[] | null = null;
  return paths.map((d) => {
    const points: Array<readonly [number, number]> = [];
    const own: number[] = [];
    let [x, y] = [0, 0];
    for (const [, command, rest] of d.matchAll(/([MLAC])([^MLAC]+)/g)) {
      const values = rest!.trim().split(" ").map(Number);
      const [toX, toY] = values.slice(-2) as [number, number];
      const [dx, dy] = [toX - x, toY - y];
      const chord = Math.hypot(dx, dy);
      if (command === "M") {
        points.push([toX, toY]);
      } else if (chord > 0) {
        const r = values[0]!;
        // An arc of a quarter turn at most: its middle is on the far side of the chord.
        const half = command === "A" ? Math.asin(Math.min(1, chord / 2 / r)) : 0;
        const side = values[4] ? 1 : -1;
        const length = command === "A" ? 2 * half * r : chord;
        const count = counts?.[own.length] ?? Math.max(1, Math.round(length / step));
        own.push(count);
        for (let i = 1; i <= count; i++) {
          const t = i / count;
          if (command === "A") {
            const angle = (2 * t - 1) * half;
            const along = (r * Math.sin(angle)) / chord;
            const out = (side * r * (Math.cos(angle) - Math.cos(half))) / chord;
            points.push([x + dx * (0.5 + along) + dy * out, y + dy * (0.5 + along) - dx * out]);
          } else if (command === "C") {
            const [ax, ay, bx, by] = values as [number, number, number, number];
            const u = 1 - t;
            const mix = (p0: number, p1: number, p2: number, p3: number) =>
              u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
            points.push([mix(x, ax, bx, toX), mix(y, ay, by, toY)]);
          } else {
            points.push([x + dx * t, y + dy * t]);
          }
        }
      }
      [x, y] = [toX, toY];
    }
    counts ??= own;
    return points;
  });
}
