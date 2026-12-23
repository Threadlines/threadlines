# UI polish checklist

Check screenshots of every user-facing change against this list before shipping (light and dark when colors change). When a new defect genre is caught in review, record its genre here.

## Spacing and alignment

- Padding is symmetric unless asymmetry is deliberate (top == bottom, left == right).
- Rows of like elements share one left edge across every row, including "All" or aggregate rows.
- Overlays and hover backings hug their content with no extra slab over neighbouring text.
- Avoid brittle fixed widths: panels derive min/max from content, and full-width rows stretch with their pane.

## States and popups

- Selected, hover, and active are three visually distinct treatments, verified in dark mode where subtle deltas collapse.
- Hover reveals swap in place within the exact footprint of what they replace (no height or offset jump).
- Exactly one popup per hover target: never combine a tooltip and a hover card on the same element, and never put native `title` attributes on decorative dots, glyphs, or badges (use `aria-label` on decoration; styled tooltips on interactive controls).
- Truncate unbounded strings (errors, paths) inside tooltips and previews.
- Empty states include quiet copy and the single action that fills the space.

## Interaction

- The whole row is the hit target (collapsible headers collapse from anywhere on the row; list rows navigate from anywhere outside inner buttons).
- Never auto-hide, auto-collapse, or reorder under the user's pointer. A toggle that moves its row to another group waits until pointer/focus leaves the list so a misclick takes one click to undo.
- Never hide the routed row when collapsing a section, and never hide blocked-on-you work.
- Manage list volume by folding (fewer rows), never by flattening rows to one line and dropping their secondary info. The experimental sidebar is the exception: only rows that need nothing from the user take one line.
- Labels and chrome are `select-none` so click-drag never underlines chrome text.

## Scroll, drawing, and copy

- Sticky headers in scrolling panes stay opaque (`--surface-solid`) so rows slide under, not through.
- Menus and popovers size to content up to a max before scrolling (no scrollbar for one row of overflow).
- Avoid overlapping translucent SVG paths; keep one radius scale; never stack a header hairline right next to a row divider.
- Live-updating timers and counts use `tabular-nums`.
- Drop headings that restate the obvious, and never mix internal names and display names on the same surface.
- Browser tests asserting layout geometry (widths, truncation, position) must load `index.css` and await `waitForProductionStyles`; screenshot tests must import the bundled Schibsted Grotesk and Cascadia Mono fontsource CSS and await `document.fonts.ready`.
