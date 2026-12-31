# Threadlines design language

Applies to the app (web, desktop, phone view). Check both light and dark modes before shipping.

## Three core rules

1. **Quiet fills group related things; borders mark necessary boundaries; shadows mean something floats above.**
   - Use `SettingsSection` / `SettingsRow` (`components/settings/settingsLayout.tsx`), `SettingsGroup`, or `surface-group` for grouped settings and lists of like items. Never hand-roll bordered cards for ordinary settings or rows.
   - Cards (filled, bordered, raised boxes) are reserved for clickable option tiles and input surfaces (the composer).
   - Floating surfaces (menus, popovers, dialogs, command palette, toasts) get elevation shadows (`elevate-popover`, `elevate-overlay`). Nothing sitting flat in the page has a shadow beyond a form control's solidity shadow.
2. **Controls in content are solid; controls in toolbars and lists are plain until hover.**
   - Decide by role, not only location:

| Role                                                 | Treatment                                                                       | Examples                                                                               |
| ---------------------------------------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Sets a value                                         | solid                                                                           | switch, dropdown, field, segmented control (2-4 fixed options; dropdown if open-ended) |
| Completes a form                                     | primary (at most one per view)                                                  | Save, Connect, Create                                                                  |
| Destructive confirmation                             | `destructive-outline` at rest; filled `destructive` only inside an alert dialog | Remove, Delete                                                                         |
| Acts on one item, shown at rest in content           | solid (`Button variant="outline"`)                                              | Sign out, Browse catalog, Retry in notice                                              |
| Acts on one item, revealed on hover in lists or chat | plain (`variant="ghost"`)                                                       | Copy, Retry, Revert, Branch, row `⋯` menu                                              |
| Acts on whole page or panel, in its header           | plain (`variant="ghost"`)                                                       | Check again, Restore defaults, view toggles                                            |
| Opens a row's detail                                 | plain chevron, or whole row is the control                                      | plugin row, provider row                                                               |
| Sets a value inside a sentence                       | inline picker (`SelectInlineTrigger`, dotted underline)                         | new-thread setup line                                                                  |

- Reuse primitives in `components/ui/` without locally restyling them. Never mix control heights (`size="sm"` vs `size="xs"`) in the same row.
- Page-level tabs use underline tabs (`components/ui/page-tabs.tsx`), never pills or boxes.

3. **Icons are plain glyphs, never in tiles. Color means something.**
   - Color signals only on/primary (`--primary` deep navy; do not brighten toward generic blue), selected/link (`--primary-readable`), unread/graph (`--primary-graph`), status (`--success` / `--success-foreground`, `--warning` / `--warning-foreground`, `--destructive`, `--info` / `--info-foreground`; never raw Tailwind color shades), active mode, or a provider's own logo mark. Neutral selection uses soft fills, never marker lines.
   - Never add new colors, radii, or shadows without developer agreement. Keep tight vertical rhythm and one-sentence descriptions (sentence case headings, no uppercase eyebrow labels).
   - Keep standalone headline numbers in proportional sans (no `tabular-nums`, which widens Schibsted Grotesk commas and decimals); use `font-mono tabular-nums` for aligned numeric columns and live counters.

## Surfaces and layout

- **Frame and work panel:** L-shaped `--frame` wraps top-left; the work panel is continuous with edge-to-edge `--border` hairlines (no floating rounded panes or gaps).
- **Headers end in a fade, not a bottom rule:** in-panel headers use `HeaderEdgeFade` so the list divider runs clean top-to-bottom (phone header keeps its rule).
- **Side strips:** surfaces touching safe-area side strips carry their fill into the strip and keep controls out (`--safe-area-left` / `--safe-area-right`, `sideStrips.ts`).
- **Custom themes and glass:** build with existing tokens so custom themes follow automatically. Surfaces hiding scrolling content use `--surface-solid`, never `--background`. New themeable tokens go in `THEME_TOKEN_NAMES` and `THEME_CONTRAST_PAIRS` (`packages/shared/src/themes/`).

## Deliberate exceptions

- Thread inbox rows keep their exact layout. The "Your turn first" sidebar layout (`enableYourTurnSidebar`) has its own: two lines under Your turn and Working (the thread, then a dot and what it waits for or is doing), one under Idle. Its three section headers carry an icon in the status color; the rows get no more icons. Grouped by computer, each section names a computer over its rows, with a hairline to tell the name from a title. Idle threads on a computer that went offline leave the list until it is back, except the open one. They show when the user picks that computer in the view options, or when every computer is offline.
- The navigation rail keeps New thread first with status color only on counts/dots.
- Title-row and rail buttons always keep a tooltip naming the action and shortcut (disabled ones explain why).
- Sign-in, error, and connection screens keep a centered floating card.
- Vendor plugin/app artwork may carry its own tile; our fallback glyphs stay plain.
- Pull Request label pills are an approved exception to the "no pills" rule.
- The start screen draws each agent's thread in that agent's own color (`AgentThreads`, `--provider-*`), and only while the agent is ready. The threads draw once and then hold still.

## Marketing site and sign-in pages

- `apps/marketing` is flatter than the app: type, spacing, and hairlines only; no cards, eyebrow labels, pills, or chips above headings; no text under 13px on the opening screen; no autoplaying video (open on click).
- Every site token follows system light/dark (`light-dark()`); inner pages reuse `styles/kit.css` and `components/kit/`.
- The eight agent threads (`--t0` to `--t7`, one color per agent, always in the agents' order) are the site's signature: the strings on the homepage, the footer logo they run into from the agent list (`lib/footerMark.ts`), and the light and dark switch. They draw or move once, on arrival or on touch, and never while idle.
- Drawings of the app copy the app: its own theme tokens (`lib/heroThemes.ts`), never tinted to suit the page, and the shared parts in `styles/window-parts.css` and `components/AppComposer.astro`. When the app's message box or thread changes, change them there.
- One background (`--bg` under the weave) runs from the top of a page to the bottom. No tinted bands: they grey the threads.
- Browser sign-in pages share `@threadlines/shared/signInPage` (inline nonced CSS, zero external requests, reduced-motion safe).
