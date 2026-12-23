/**
 * The picture "Show me" opens to try drawing on: a small web page with a
 * button out of line, so there is something to circle.
 */
const SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="750" viewBox="0 0 1200 750" font-family="system-ui, sans-serif">
<rect width="1200" height="750" fill="#f6f6f7"/>
<rect x="60" y="50" width="1080" height="650" rx="18" fill="#fff" stroke="#dcdce0" stroke-width="2"/>
<rect x="110" y="96" width="150" height="24" rx="12" fill="#c9c9cf"/>
<g fill="#dcdce0"><rect x="830" y="98" width="72" height="20" rx="10"/><rect x="926" y="98" width="72" height="20" rx="10"/><rect x="1022" y="98" width="72" height="20" rx="10"/></g>
<text x="600" y="312" font-size="60" font-weight="700" fill="#232326" text-anchor="middle">Plan your next trip</text>
<text x="600" y="372" font-size="28" fill="#6d6d75" text-anchor="middle">Save places, dates and tickets in one list.</text>
<rect x="690" y="452" width="232" height="76" rx="14" fill="#232326"/>
<text x="806" y="500" font-size="28" font-weight="600" fill="#fff" text-anchor="middle">Get started</text>
</svg>`;

export const DRAWING_SAMPLE_PICTURE = {
  name: "Sample picture",
  detail: "Press the pencil to draw.",
  src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(SVG)}`,
} as const;
